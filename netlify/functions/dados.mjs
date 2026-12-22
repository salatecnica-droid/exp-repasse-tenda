// Lê a base de projetos do Notion e devolve só os dados do repasse Tenda em JSON.
// A chave do Notion fica nas variáveis de ambiente do Netlify e nunca chega ao navegador.
//
// Variáveis de ambiente (Netlify > Project configuration > Environment variables):
//   NOTION_TOKEN        chave da integração (começa com "ntn_" ou "secret_")
//   NOTION_DB_PROJETOS  link ou ID da base de projetos (a base original, não a visualização)
//   NOTION_DB_LEGAL     (opcional) link da base de legalização; vazio ou igual à de projetos = mesma base
//   CLIENTE_ID          link ou ID da página do cliente Tenda (a que aparece na coluna CLIENTES)
//                       (opcional: sem ele, o site filtra pelo nome TENDA no título)

// Nomes das colunas no Notion. Se alguém renomear uma coluna lá, ajuste aqui.
const COLUNAS = {
  clientes: "CLIENTES",
  status: "Status",
  disciplina: "Disciplina",
  etapa: "Etapa",
  statusAtual: "Status Atual",
  entrega: "Próxima Entrega",
  pendencias: "Pendências para Próx. Etapa",
  legalStatus: "Status Legal",
  legalPrazo: "Prazo",
  legalRetorno: "Previsão de retorno",
  legalDisciplina: "Disciplina",
  // v4: dados do processo atual (visualização "Status Legal - Projeto de Incêndio")
  legalProtocolo: "Protocolo atual geral",
  legalRetornoGeral: "Prazo de retorno geral",
  legalAprovacao: "Data aprovação geral",
  legalComprovante: "Comprovante", // opcional: arquivo ou link no cartão (só comprovante de protocolo/aprovação)
  // Cartões de protocolo (sub-itens criados pelo botão "Criar Protocolo"; visualização "Histórico Protocolos INC")
  protData: "Data protocolo",
  protRetorno: "Prazo de retorno",
  protAprovacao: "Data aprovação protocolo",
  protTipo: "Tipo de processo", // 1 PROTOCOLO ou REANALISE (seleção no cartão de protocolo)
  protRetornoDoc: "Documento orgão", // arquivo devolvido pelo órgão: laudo de correção ou certificado de aprovação (opcional)
  // o protocolo usa também "Status Legal" e "Comprovante"; "Nº do Processo protocolo" nunca vai para o site
  // Nunca vão para o site (confidenciais/internos): "Nº Processo atual", "CNPJ", "O que fazer? (resumo)", "Notas"
  // Linha do tempo (Gantt): início e fim de cada cartão (mãe de projeto completo, cartão de Incêndio e disciplinas)
  inicio: "Data de inicio adotada", // fórmula: Sprint Date ou, se vazia, Data Ideal Inicio (Próxima Entrega menos os dias da etapa)
  fim: "Próxima Entrega",
  // (opcional) linha de produto do empreendimento
  linha: "Linha de produto",
};
// Mesmas regras de filtro da visualização TENDA no Notion
const STATUS_EXCLUIDO = "ARQUIVADO";
const LEGAL_SIGLAS = ["INC", "ELE", "SBE", "INF"]; // disciplinas que têm legalização (INF = Infraestrutura)
const DISCIPLINA_EXCLUIDA = "CRON";
const CLIENTE = "Tenda"; // nome exibido no site
const CLIENTE_TEXTO = "TENDA"; // usado no filtro pelo título se CLIENTE_ID não estiver configurado ou não achar nada
const FUSO = "America/Sao_Paulo"; // para calcular "hoje" nas próximas entregas
// Checklist por etapa: caixas de seleção do projeto com o nome "EP - Arquitetura", "PB - Estrutural"...
// Caixas sem esse prefixo (ex.: "Plano de trabalho", que é interno) ficam de fora
const CHECKLIST_PREFIXO = /^\s*(EP|AP|PL|PB|EX|PE)\s*[-–—]\s*(.+?)\s*$/i;

const API = process.env.NOTION_API_BASE || "https://api.notion.com";
const VERSAO = "2025-09-03";
const CACHE_SEGUNDOS = 300;

const env = (k) => (process.env[k] || "").trim();
// Aceita link do Notion ou ID puro e devolve o ID com hífens
function idDe(texto) {
  // Link de página aberta "por cima" (…?p=ID) aponta para a página do parâmetro p
  const t = String(texto || "").replace(/-/g, "");
  const m = t.match(/[?&]p=([0-9a-f]{32})/i)?.slice(1) || t.match(/[0-9a-f]{32}/i);
  if (!m) return null;
  const h = m[0].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function notion(caminho, metodo = "GET", corpo) {
  for (let tentativa = 0; tentativa < 4; tentativa++) {
    const r = await fetch(API + caminho, {
      method: metodo,
      headers: {
        Authorization: `Bearer ${env("NOTION_TOKEN")}`,
        "Notion-Version": VERSAO,
        "Content-Type": "application/json",
      },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    if (r.status === 429) { // limite de acessos do Notion: espera e tenta de novo
      const espera = Number(r.headers.get("retry-after") || 1);
      await new Promise((ok) => setTimeout(ok, espera * 1000));
      continue;
    }
    const json = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(json.message || `Notion respondeu ${r.status}`);
      e.status = r.status; e.code = json.code;
      throw e;
    }
    return json;
  }
  throw new Error("Notion ocupado (muitas tentativas)");
}

// Uma "base" do Notion pode ter mais de uma fonte de dados; usamos a primeira
async function fonteDe(dbId) {
  const db = await notion(`/v1/databases/${dbId}`);
  const ds = db.data_sources && db.data_sources[0];
  if (!ds) throw new Error("A base não tem fonte de dados");
  return notion(`/v1/data_sources/${ds.id}`);
}

async function consultar(fonteId, filtro) {
  const paginas = [];
  let cursor;
  do {
    const corpo = { page_size: 100, filter: filtro };
    if (cursor) corpo.start_cursor = cursor;
    const r = await notion(`/v1/data_sources/${fonteId}/query`, "POST", corpo);
    paginas.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return paginas;
}

// Transforma qualquer tipo de propriedade do Notion em texto, lista ou data simples
function valor(p) {
  if (!p) return null;
  switch (p.type) {
    case "title": case "rich_text":
      return (p[p.type] || []).map((t) => t.plain_text).join("").trim() || null;
    case "select": case "status":
      return p[p.type] ? p[p.type].name : null;
    case "multi_select":
      return p.multi_select.map((o) => o.name);
    case "date":
      return p.date ? p.date.start.slice(0, 10) : null;
    case "number": return p.number;
    case "checkbox": return p.checkbox;
    case "relation": return p.relation.map((r) => r.id);
    case "people": return p.people.map((u) => u.name).filter(Boolean);
    case "unique_id": return p.unique_id ? `${p.unique_id.prefix || ""}${p.unique_id.number}` : null;
    case "formula": {
      const f = p.formula;
      if (!f) return null;
      if (f.type === "date") return f.date ? f.date.start.slice(0, 10) : null;
      return f[f.type] ?? null;
    }
    case "rollup": {
      const r = p.rollup;
      if (!r) return null;
      if (r.type === "array") return r.array.map(valor).flat().filter((v) => v != null && v !== "");
      if (r.type === "date") return r.date ? r.date.start.slice(0, 10) : null;
      return r[r.type] ?? null;
    }
    default: return null;
  }
}
const texto = (v) => (Array.isArray(v) ? v.join(", ") : v == null ? null : String(v).trim() || null);
const lista = (v) => (v == null ? [] : (Array.isArray(v) ? v : [v]).map(String).filter(Boolean));
const prop = (pg, nome) => valor(pg.properties[nome]);
const titulo = (pg) => {
  const p = Object.values(pg.properties).find((x) => x.type === "title");
  return valor(p) || "";
};
// Acha a coluna mesmo com diferença de acento ou maiúscula ("Data de inicio adotada" = "Data de início adotada")
const semAcento = (t) => String(t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const colunaDe = (props, nome, ...alternativas) => {
  if (props[nome]) return nome;
  const ks = Object.keys(props), achar = (f) => ks.find((n) => f(semAcento(n)));
  return achar((n) => n === semAcento(nome)) || alternativas.map((re) => achar((n) => re.test(n))).find(Boolean);
};
// Data em qualquer formato que o Notion devolva (data, fórmula, rollup em lista, texto "dd/mm/aaaa") → "aaaa-mm-dd"
function isoDe(v) {
  if (Array.isArray(v)) return v.map(isoDe).filter(Boolean).sort()[0] || null;
  if (v && typeof v === "object" && v.start) return isoDe(v.start);
  const t = String(v ?? "").trim(); let m;
  if ((m = t.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  // Fórmula que devolve texto: "September 1, 2026", "Sep 1, 2026" ou "1 de setembro de 2026"
  const MES = { jan: 1, fev: 2, feb: 2, mar: 3, abr: 4, apr: 4, mai: 5, may: 5, jun: 6, jul: 7, ago: 8, aug: 8, set: 9, sep: 9, out: 10, oct: 10, nov: 11, dez: 12, dec: 12 };
  const n2 = (x) => String(x).padStart(2, "0"), mes = (x) => MES[semAcento(x).slice(0, 3)];
  if ((m = t.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})/)) && mes(m[1])) return `${m[3]}-${n2(mes(m[1]))}-${n2(m[2])}`;
  if ((m = t.match(/^(\d{1,2})\s+de\s+([A-Za-zÀ-ú]+)\.?\s+de\s+(\d{4})/i)) && mes(m[2])) return `${m[3]}-${n2(mes(m[2]))}-${n2(m[1])}`;
  return null;
}
// Período da linha: início pela "Data de início adotada", fim pela "Data de entrega" (ou o fim do próprio intervalo de início)
function periodo(pg, cIni, cFim) {
  const ini = cIni ? valor(pg.properties[cIni]) : null;
  const fimProp = cFim ? valor(pg.properties[cFim]) : null;
  const fim = fimProp || (cIni && pg.properties[cIni]?.date?.end ? pg.properties[cIni].date.end.slice(0, 10) : null);
  const a = isoDe(ini), b = isoDe(fim);
  if (!a || !b) return null;
  return a <= b ? { inicio: a, fim: b } : { inicio: b, fim: a };
}
const codigoDe = (t) => (String(t).match(/^\s*(\d{4,6})/) || [])[1] || null;

// Lê as caixas de seleção do checklist (marcada = concluída)
function checklistDe(pg) {
  const itens = [];
  for (const [nome, p] of Object.entries(pg.properties)) {
    if (p.type !== "checkbox") continue;
    const m = nome.match(CHECKLIST_PREFIXO);
    if (m) itens.push({ etapa: m[1].toUpperCase(), item: m[2], ok: p.checkbox });
  }
  return itens;
}

// Comprovante: arquivo (link do Notion, vale 1 hora) ou link externo; devolve o primeiro
function comprovanteDe(p) {
  if (!p) return null;
  if (p.type === "files") { const f = p.files[0]; return f ? (f.file?.url || f.external?.url || null) : null; }
  if (p.type === "url") return p.url || null;
  if (p.type === "rollup" && p.rollup?.type === "array") { for (const x of p.rollup.array) { const u = comprovanteDe(x); if (u) return u; } }
  return null;
}
// Sub-itens do cartão de legalização = protocolos criados pelo botão "Criar Protocolo"
const subitensDe = (pg) => {
  const k = Object.keys(pg.properties).find((n) => pg.properties[n].type === "relation" && /^sub.?ite/i.test(semAcento(n)));
  return k ? pg.properties[k].relation.map((r) => r.id) : [];
};

// Monta um filtro de "diferente de" / "não vazio" respeitando o tipo da coluna
function filtroTexto(esquema, nome, cond) {
  const p = esquema.properties[nome];
  if (!p) throw new Error(`Coluna "${nome}" não encontrada na base`);
  return { property: nome, [p.type]: cond };
}

// GET: resposta guardada no cache do Netlify por alguns minutos.
// POST: botão "Atualizar" do site; lê o Notion na hora e não usa nem grava cache (o Netlify nunca guarda POST).
export default async (req) => {
  const forcar = req?.method === "POST";
  const faltando = ["NOTION_TOKEN", "NOTION_DB_PROJETOS"].filter((k) => !env(k));
  if (faltando.length) {
    return Response.json({ erro: `Configuração incompleta no Netlify: ${faltando.join(", ")}` }, { status: 503 });
  }
  try {
    const avisos = [];
    const idProj = idDe(env("NOTION_DB_PROJETOS")), idLegal = idDe(env("NOTION_DB_LEGAL"));
    const mesmaBase = !idLegal || idLegal === idProj; // legalização nas próprias linhas de disciplina
    const esqProj = await fonteDe(idProj);
    const esqLegal = mesmaBase ? esqProj : await fonteDe(idLegal);

    // 1) Projetos e disciplinas da Tenda
    const regras = [
      filtroTexto(esqProj, COLUNAS.status, { does_not_equal: STATUS_EXCLUIDO }),
      filtroTexto(esqProj, COLUNAS.disciplina, { does_not_equal: DISCIPLINA_EXCLUIDA }),
      filtroTexto(esqProj, COLUNAS.disciplina, { is_not_empty: true }),
    ];
    // Coluna de clientes: usa "CLIENTES" se existir; senão procura uma relação com "client" no nome
    const props = esqProj.properties;
    if (!props[COLUNAS.clientes]) {
      const achada = Object.keys(props).find((n) => props[n].type === "relation" && /client/i.test(n));
      if (achada) COLUNAS.clientes = achada;
    }
    const tituloNome = Object.keys(props).find((n) => props[n].type === "title");
    const porTexto = { property: tituloNome, title: { contains: CLIENTE_TEXTO } };
    const clienteId = idDe(env("CLIENTE_ID"));
    let linhas = [];
    if (clienteId && props[COLUNAS.clientes]?.type === "relation") {
      const porRel = { property: COLUNAS.clientes, relation: { contains: clienteId } };
      linhas = await consultar(esqProj.id, { and: [porRel, ...regras] });
      if (!linhas.length) avisos.push("CLIENTE_ID não encontrou nenhum projeto; filtrando pelo nome TENDA no título.");
    } else if (!clienteId) avisos.push("CLIENTE_ID não configurado: filtrando pelo nome TENDA no título.");
    if (!linhas.length) linhas = await consultar(esqProj.id, { and: [porTexto, ...regras] });
    if (!linhas.length) avisos.push("Nenhuma linha encontrada para a Tenda. Confira CLIENTE_ID e a conexão da base.");

    const cIni = colunaDe(props, COLUNAS.inicio, /INICIO ADOTAD/i, /DATA DE INICIO/i, /^INICIO/i);
    const cFim = colunaDe(props, COLUNAS.fim, /^PROXIMA ENTREGA/i, /^DATA FINAL ADOTADA/i, /^DATA DE ENTREGA/i, /^DATA (DE )?FIM/i);
    const cLinha = colunaDe(props, COLUNAS.linha, /LINHA/i);
    // Linha de produto: aceita texto, seleção, rollup ou relação com a base de linhas.
    // Na relação, a API só devolve o ID: o nome vem do título de cada página relacionada (uma leitura por linha).
    const nomeLinha = new Map();
    if (cLinha && props[cLinha].type === "relation") {
      const ids = [...new Set(linhas.flatMap((pg) => (pg.properties[cLinha]?.relation || []).map((r) => r.id)))];
      let falhas = 0;
      for (let i = 0; i < ids.length; i += 3) {
        const lote = await Promise.all(ids.slice(i, i + 3).map((id) => notion(`/v1/pages/${id}`).catch(() => null)));
        lote.forEach((pg, j) => { if (pg && pg.properties) nomeLinha.set(ids[i + j], titulo(pg)); else falhas++; });
      }
      avisos.push(falhas
        ? `Linha de produto (relação): ${falhas} de ${ids.length} linhas não puderam ser lidas. Compartilhe a base de linhas de produto com a integração do repasse (••• → Conexões).`
        : `Linha de produto lida pela relação: ${ids.length} linha(s)${ids.length ? ` (${[...nomeLinha.values()].join(", ")})` : ""}.`);
    }
    const linhaDaPagina = (pg) => {
      if (!cLinha) return null;
      const v = props[cLinha].type === "relation" ? (pg.properties[cLinha]?.relation || []).map((r) => nomeLinha.get(r.id)).filter(Boolean) : prop(pg, cLinha);
      const t = texto(v); // o site já escreve "Linha" antes do nome: tira o prefixo se vier no título
      return t ? t.replace(/^linha\s+(de\s+produto\s+)?/i, "").trim() || null : null;
    };
    if (!cIni || !cFim) avisos.push(`Coluna "${!cIni ? COLUNAS.inicio : COLUNAS.fim}" não encontrada: o cronograma (Gantt) fica sem essas datas. Colunas com data na base: ${Object.keys(props).filter((n) => /DATA|INICIO|ENTREGA|PRAZO/i.test(semAcento(n))).join(", ")}`);
    const ehCoor = (pg) => String(prop(pg, COLUNAS.disciplina) || "").toUpperCase() === "COOR";
    // v4: colunas do processo legal atual (aceita pequenas diferenças de nome)
    const cProt = colunaDe(props, COLUNAS.legalProtocolo, /^PROTOCOLO ATUAL/i, /^DATA (DO )?PROTOCOLO/i);
    const cRetG = colunaDe(props, COLUNAS.legalRetornoGeral, /^PRAZO DE RETORNO/i);
    const cAprov = colunaDe(props, COLUNAS.legalAprovacao, /^DATA (DE )?APROVACAO/i);
    const cComp = colunaDe(props, COLUNAS.legalComprovante, /^COMPROVANTE/i);
    if (!cProt || !cRetG || !cAprov) avisos.push(`Colunas do processo legal não encontradas: ${[!cProt && COLUNAS.legalProtocolo, !cRetG && COLUNAS.legalRetornoGeral, !cAprov && COLUNAS.legalAprovacao].filter(Boolean).join(", ")}.`);
    // Cartões de protocolo: se o protocolo mais recente tiver dados, eles valem; se não, valem as propriedades do cartão geral
    const cPData = colunaDe(props, COLUNAS.protData, /^DATA (DO )?PROTOCOLO$/i);
    const cPRet = colunaDe(props, COLUNAS.protRetorno, /^PRAZO DE RETORNO$/i);
    const cPAprov = colunaDe(props, COLUNAS.protAprovacao, /^DATA (DE )?APROVACAO (DO )?PROTOCOLO/i);
    const cPDoc = colunaDe(props, COLUNAS.protRetornoDoc, /^DOCUMENTO (DO )?ORGAO/i, /^DOCUMENTO$/i, /^RETORNO DO ORGAO/i, /LAUDO/i, /CERTIFICADO/i);
    const cPTipo = colunaDe(props, COLUNAS.protTipo, /^TIPO (DE )?PROCESSO/i, /^TIPO (DE )?PROTOCOLO/i);
    const doProtocolo = (pg) => {
      const d = {
        status: texto(prop(pg, COLUNAS.legalStatus)),
        tipo: cPTipo ? texto(prop(pg, cPTipo)) : null, // não conta como dado do protocolo (temDados)
        protocolo: cPData ? isoDe(prop(pg, cPData)) : null,
        retorno: cPRet ? isoDe(prop(pg, cPRet)) : null,
        aprovacao: cPAprov ? isoDe(prop(pg, cPAprov)) : null,
        comprovante: cComp ? comprovanteDe(pg.properties[cComp]) : null,
      };
      d.retornoDoc = cPDoc ? comprovanteDe(pg.properties[cPDoc]) : null; // laudo de correção ou certificado de aprovação
      d.temDados = !!(d.protocolo || d.retorno || d.aprovacao || d.comprovante || d.retornoDoc);
      return d;
    };
    const protocolosPorCartao = new Map(); // id do cartão geral -> [protocolos], o mais recente primeiro
    const idsProtocolo = new Set(); // cartões de protocolo: nunca entram como disciplina
    const legalDaLinha = (pg, sigla) => {
      const subs = subitensDe(pg), protocolo = cProt ? isoDe(prop(pg, cProt)) : null;
      const geral = {
        sigla,
        status: texto(prop(pg, COLUNAS.legalStatus)),
        prazo: texto(prop(pg, COLUNAS.legalPrazo)),
        retorno: (cRetG && isoDe(prop(pg, cRetG))) || isoDe(prop(pg, COLUNAS.legalRetorno)),
        protocolo,
        aprovacao: cAprov ? isoDe(prop(pg, cAprov)) : null,
        protocolos: subs.length || (protocolo ? 1 : 0), // quantos protocolos já foram feitos
        // Comprovante só do protocolo atual (o mais recente). Nunca do cartão geral nem de protocolo antigo
        comprovante: null,
        fonte: "cartao",
      };
      const prots = protocolosPorCartao.get(pg.id) || [];
      if (!prots.length) return geral;
      geral.protocolos = prots.length;
      // Histórico para o site: todos os protocolos, o mais recente primeiro (n = 1 é o mais antigo). Sem nº do processo
      geral.historico = prots.map((x, i) => ({ n: prots.length - i, atual: i === 0, status: x.status, tipo: x.tipo || null, protocolo: x.protocolo,
        retorno: x.retorno, aprovacao: x.aprovacao, comprovante: x.comprovante || null, retornoDoc: x.retornoDoc || null }));
      const atual = prots[0]; // o mais recente (pela Data protocolo; sem data, pela criação do cartão)
      if (!atual.temDados) return geral; // protocolo atual ainda vazio: datas do cartão geral, sem comprovante
      // Protocolo atual com dados: substitui o cartão geral por inteiro (sem misturar datas de protocolos diferentes)
      return { ...geral, historico: geral.historico, status: atual.status || geral.status, protocolo: atual.protocolo, retorno: atual.retorno, aprovacao: atual.aprovacao,
        comprovante: atual.comprovante || null, fonte: "protocolo" };
    };
    // Protocolos (sub-itens dos cartões de legalização) não são disciplinas: ficam fora da lista
    const naoCoor = new Set(linhas.filter((x) => !ehCoor(x)).map((x) => x.id));
    // Lê os cartões de protocolo (filhos do cartão de legalização, criados pelo botão "Criar Protocolo").
    // Não depende do nome da relação: usa as relações da base com ela mesma e reconhece o protocolo pelo
    // código do projeto no título + "Protocolo" no nome (ou por estar numa relação de sub-itens).
    {
      const relProprias = Object.keys(props).filter((n) => props[n].type === "relation" &&
        [esqProj.id, idProj].includes(props[n].relation?.data_source_id || props[n].relation?.database_id));
      const relSub = relProprias.filter((n) => /^sub.?(ite|proj)|protocol/i.test(semAcento(n))); // "sub-project" na base da EXP
      const ehTituloProtocolo = (pg) => /protocolo/i.test(titulo(pg));
      const idsCand = new Map(); // id candidato -> cartão geral
      const cartoes = linhas.filter((pg) => !ehCoor(pg) && !ehTituloProtocolo(pg) && texto(prop(pg, COLUNAS.legalStatus)));
      for (const pg of cartoes) for (const n of relProprias) for (const r of pg.properties[n]?.relation || []) if (r.id !== pg.id) idsCand.set(r.id, { pai: pg, sub: relSub.includes(n) });
      const porId = new Map(linhas.map((x) => [x.id, x]));
      const resto = [...idsCand.keys()].filter((id) => !porId.has(id)).slice(0, 80);
      for (let i = 0; i < resto.length; i += 3) {
        const lote = await Promise.all(resto.slice(i, i + 3).map((id) => notion(`/v1/pages/${id}`).catch(() => null)));
        for (const pg of lote) if (pg?.id) porId.set(pg.id, pg);
      }
      let lidos = 0;
      for (const [id, { pai, sub }] of idsCand) {
        const pg = porId.get(id);
        if (!pg || ehCoor(pg)) continue;
        const mesmoCodigo = !codigoDe(titulo(pai)) || codigoDe(titulo(pg)) === codigoDe(titulo(pai));
        if (!mesmoCodigo || !(ehTituloProtocolo(pg) || sub)) continue; // não é protocolo deste cartão
        idsProtocolo.add(id); lidos++;
        if (!protocolosPorCartao.has(pai.id)) protocolosPorCartao.set(pai.id, []);
        protocolosPorCartao.get(pai.id).push({ ...doProtocolo(pg), criado: pg.created_time || "" });
      }
      for (const lista of protocolosPorCartao.values()) lista.sort((a, b) => String(b.protocolo || b.criado).localeCompare(String(a.protocolo || a.criado)));
      const comDados = [...protocolosPorCartao.values()].filter((l) => l[0]?.temDados).length;
      avisos.push(`Protocolos: ${lidos} cartões de protocolo encontrados em ${protocolosPorCartao.size} cartões de legalização; ${comDados} usam o protocolo mais recente. Relações da base com ela mesma: ${relProprias.join(", ") || "nenhuma"}.${!cPData ? ` Coluna "${COLUNAS.protData}" não encontrada.` : ""}${!cPTipo ? ` Coluna "${COLUNAS.protTipo}" não encontrada.` : ""}`);
    }
    const ehProtocolo = (pg) => idsProtocolo.has(pg.id) || /protocolo/i.test(titulo(pg)) || (!ehCoor(pg) && Object.values(pg.properties).some((p) => p.type === "relation" && /^(parent|item principal|item pai)/i.test(semAcento(Object.keys(pg.properties).find((k) => pg.properties[k] === p))) && p.relation.some((r) => naoCoor.has(r.id))));
    const projetos = new Map();
    // Projeto a partir de uma linha: o cartão mãe (COOR) ou, sem ele, a própria linha da disciplina (ex.: projetos só de Incêndio)
    const novoProjeto = (pg) => {
      const t = titulo(pg);
      const m = t.match(/()()\[(.+?)\]/); // "25012 - Tenda [NOME DO EMPREENDIMENTO]" → nome entre colchetes; o código interno fica escondido
      return {
        id: pg.id,
        titulo: t,
        codigo: codigoDe(t),
        js: null, // a Tenda não tem código próprio no título
        nome: m ? m[3].trim() : t,
        cliente: CLIENTE,
        etapa: texto(prop(pg, COLUNAS.etapa)),
        status: texto(prop(pg, COLUNAS.statusAtual)),
        entrega: texto(prop(pg, COLUNAS.entrega)),
        pendencias: lista(prop(pg, COLUNAS.pendencias)),
        requisitos: checklistDe(pg),
        linha: linhaDaPagina(pg),
        cronograma: (() => { const per = periodo(pg, cIni, cFim); return per ? [{ etapa: texto(prop(pg, COLUNAS.etapa)), ...per }] : []; })(),
        disciplinas: [],
        legal: [],
        // reserva: status legal no próprio cartão mãe (usado se o projeto não tiver linha de Incêndio)
        _legal: texto(prop(pg, COLUNAS.legalStatus)) ? legalDaLinha(pg, "INC") : null,
      };
    };
    for (const pg of linhas.filter(ehCoor)) projetos.set(pg.id, novoProjeto(pg));
    if (cIni && cFim) {
      const comDatas = linhas.filter((pg) => periodo(pg, cIni, cFim)).length;
      avisos.push(`Cronograma: ${comDatas} de ${linhas.length} cartões têm "${cIni}" e "${cFim}" preenchidas.`);
    }
    if (cIni && cFim && projetos.size && ![...projetos.values()].some((p) => p.cronograma.length)) {
      const ex = linhas.find(ehCoor);
      avisos.push(`Colunas "${cIni}" (${props[cIni].type}) e "${cFim}" (${props[cFim].type}) encontradas, mas nenhum projeto (linha COOR) tem as duas datas preenchidas.${ex ? ` Exemplo "${titulo(ex)}": início=${JSON.stringify(valor(ex.properties[cIni]))}, fim=${JSON.stringify(valor(ex.properties[cFim]))}` : ""}`);
    }
    const porCodigo = new Map([...projetos.values()].map((p) => [p.codigo, p]));
    // Disciplina pertence ao projeto pelo subitem (relação) ou, se não houver, pelo código no título
    const donoDe = (pg) => {
      for (const p of Object.values(pg.properties)) {
        if (p.type === "relation") for (const r of p.relation) if (projetos.has(r.id)) return projetos.get(r.id);
      }
      return porCodigo.get(codigoDe(titulo(pg)));
    };
    for (const pg of linhas.filter((x) => !ehCoor(x) && !ehProtocolo(x))) {
      let dono = donoDe(pg);
      if (!dono) { // sem cartão mãe: a própria linha vira o projeto (comum na Tenda, em projetos só de Incêndio)
        dono = novoProjeto(pg); projetos.set(pg.id, dono); if (dono.codigo && !porCodigo.has(dono.codigo)) porCodigo.set(dono.codigo, dono);
      }
      const sigla = texto(prop(pg, COLUNAS.disciplina));
      dono.disciplinas.push({
        sigla,
        etapa: texto(prop(pg, COLUNAS.etapa)),
        status: texto(prop(pg, COLUNAS.statusAtual)),
        entrega: texto(prop(pg, COLUNAS.entrega)),
        ...(periodo(pg, cIni, cFim) || {}),
      });
      // Mesma base: Incêndio, Elétrico, SBE e Infraestrutura trazem a legalização na própria linha
      const statusLegal = mesmaBase ? texto(prop(pg, COLUNAS.legalStatus)) : null;
      if (statusLegal && LEGAL_SIGLAS.includes(String(sigla).toUpperCase())) {
        dono.legal.push(legalDaLinha(pg, sigla));
      }
    }

    // 2) Legalização: só as linhas ligadas a esses projetos
    if (mesmaBase && !esqProj.properties[COLUNAS.legalStatus]) avisos.push(`Coluna "${COLUNAS.legalStatus}" não encontrada na base.`);
    if (projetos.size && !mesmaBase) {
      const tituloLegal = Object.keys(esqLegal.properties).find((k) => esqLegal.properties[k].type === "title");
      const ou = [...porCodigo.keys()].filter(Boolean).map((c) => ({ property: tituloLegal, title: { starts_with: c } }));
      const legais = await consultar(esqLegal.id, { or: ou });
      for (const pg of legais) {
        const dono = donoDe(pg);
        if (!dono) continue;
        dono.legal.push({
          sigla: texto(prop(pg, COLUNAS.legalDisciplina)),
          status: texto(prop(pg, COLUNAS.legalStatus)),
          prazo: texto(prop(pg, COLUNAS.legalPrazo)),
          retorno: texto(prop(pg, COLUNAS.legalRetorno)),
        });
      }
    }

    // Um projeto por empreendimento: junta cartões COOR repetidos (mesmo código, ou mesmo cliente e nome)
    // e COOR que seja sub-item de outro COOR (cópia, modelo ou protocolo com Disciplina = COOR).
    // Fica o cartão com mais dados; o aviso diz quais cartões foram ignorados, para limpar no Notion.
    {
      const relPai = (pg) => Object.entries(pg.properties).filter(([k, p]) => p.type === "relation" && /^(parent|item principal|item pai)/i.test(semAcento(k))).flatMap(([, p]) => p.relation.map((r) => r.id));
      const pai = new Map(); // união: id → representante
      const raiz = (id) => { while (pai.has(id) && pai.get(id) !== id) id = pai.get(id); return id; };
      const unir = (a, b) => { const ra = raiz(a), rb = raiz(b); if (ra !== rb) pai.set(rb, ra); };
      const porChave = new Map();
      for (const p of projetos.values()) {
        pai.set(p.id, raiz(p.id));
        const chaves = [p.codigo && `c:${p.codigo}`, p.nome && `n:${semAcento(p.cliente || "")}|${semAcento(p.nome)}`].filter(Boolean);
        for (const k of chaves) { if (porChave.has(k)) unir(porChave.get(k), p.id); else porChave.set(k, p.id); }
      }
      for (const pg of linhas) if (projetos.has(pg.id)) for (const id of relPai(pg)) if (id !== pg.id && projetos.has(id)) unir(id, pg.id);
      const grupos = new Map();
      for (const p of projetos.values()) { const r = raiz(p.id); grupos.set(r, [...(grupos.get(r) || []), p]); }
      const urlDe = new Map(linhas.map((pg) => [pg.id, pg.url]));
      const peso = (p) => p.disciplinas.length * 100 + p.legal.length * 10 + (p.etapa ? 4 : 0) + (p.status ? 2 : 0) + (p.cronograma.length ? 1 : 0);
      const vazio = (v) => v == null || (Array.isArray(v) && !v.length);
      for (const g of grupos.values()) {
        if (g.length < 2) continue;
        g.sort((a, b) => peso(b) - peso(a));
        const [fica, ...sai] = g;
        for (const d of sai) {
          fica.disciplinas.push(...d.disciplinas);
          fica.legal.push(...d.legal);
          for (const [k, v] of Object.entries(d)) if (k !== "id" && vazio(fica[k]) && !vazio(v)) fica[k] = v;
          projetos.delete(d.id);
        }
        avisos.push(`Cartão COOR repetido para "${fica.titulo}": ${g.length} cartões no Notion. Mantido ${urlDe.get(fica.id) || fica.id}; ignorado(s): ${sai.map((d) => `"${d.titulo}" ${urlDe.get(d.id) || d.id}`).join("; ")}. Confira se é cópia, modelo ou sub-item com Disciplina = COOR.`);
      }
    }

    // Lista completa de pendências possíveis = opções do campo de múltipla seleção, na ordem do Notion
    const campoPend = esqProj.properties[COLUNAS.pendencias];
    const opcoesPendencias = campoPend && campoPend.type === "multi_select"
      ? (campoPend.multi_select?.options || []).map((o) => o.name)
      : null;

    for (const p of projetos.values()) {
      if (p._legal && !p.legal.some((l) => String(l.sigla).toUpperCase() === "INC")) p.legal.push(p._legal);
      delete p._legal;
    }
    const corpo = {
      fonte: "notion",
      atualizado: new Date().toISOString(),
      hoje: new Date().toLocaleDateString("en-CA", { timeZone: FUSO }),
      clientes: [CLIENTE],
      analistas: [], // a Tenda não tem analistas específicos
      opcoesPendencias,
      projetos: [...projetos.values()],
      avisos,
    };
    return Response.json(corpo, {
      headers: forcar ? { "Cache-Control": "no-store" } : {
        // O navegador sempre pergunta; o Netlify guarda a resposta por 5 minutos
        "Cache-Control": "public, max-age=0, must-revalidate",
        "Netlify-CDN-Cache-Control": `public, durable, s-maxage=${CACHE_SEGUNDOS}, stale-while-revalidate=${CACHE_SEGUNDOS}`,
      },
    });
  } catch (e) {
    const dica = e.status === 401 ? "A chave do Notion (NOTION_TOKEN) é inválida."
      : e.status === 404 || e.code === "object_not_found" ? "A integração não tem acesso a alguma das bases. No Notion, abra cada base e adicione a integração em ••• > Conexões."
      : e.message.replace(/^Configuração/, "Configuração");
    return Response.json({ erro: dica }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
};

export const config = { path: "/api/dados" };
