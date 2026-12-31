// Robô de leitura de demos: para cada pessoa que ligou a leitura no site, busca as partidas novas,
// manda ler as demos (várias ao mesmo tempo, cada uma no seu processo: ler-uma.mjs) e entrega cada partida
// ao Worker assim que ela fica pronta. Nunca imprime apelidos nem códigos.
import SteamUser from 'steam-user';
import GlobalOffensive from 'globaloffensive';
import { decodeMatchShareCode } from 'csgo-sharecode';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { lerLugares, resumoLugares, empacotar } from './lugares.mjs';

const require = createRequire(import.meta.url);
let VERSAO_LEITOR = '?';
try { VERSAO_LEITOR = require('@laihoe/demoparser2/package.json').version; } catch { /* sem a versão, segue */ }

const env = (k) => {
  const v = (process.env[k] || '').trim();
  if (!v) { console.error(`FALTA o segredo ${k}`); process.exit(1); }
  return v;
};
const STEAM_API_KEY = env('STEAM_API_KEY');
const REFRESH = env('STEAM_REFRESH_TOKEN');
const WORKER = env('WORKER_URL').replace(/\/$/, '');
const ROBO = env('ROBO_SECRET');
const POR_PESSOA = Number(process.env.MAX_POR_PESSOA || 10);     // partidas novas por pessoa a cada execução
const LIMITE_MIN = Number(process.env.LIMITE_MINUTOS || 40);     // para antes de estourar o tempo do GitHub
const CONFERIR = process.env.CONFERIR === 'sim';
// gravação ainda não liberada: em vez de desligar e voltar depois, pergunta de novo a cada 30 s, até 8 vezes (4 min)
const PORTA_MS = Number(process.env.ESPERA_DEMO_MS || 30000), PORTA_VEZES = 8, PORTA_IDADE_MS = 3 * 3600e3; // só para partida que começou há menos de 3 horas
const PREVIA_IDADE_MS = 12 * 3600e3; // o placar vai na frente até 12 horas depois: é ele que avisa o fechamento da semana que falta uma análise
const LEITURAS = Number(process.env.LEITURAS || (CONFERIR ? 4 : 2)); // demos lidas ao mesmo tempo (a conferência testa com 4)
const LIMITE_DEMO_MIN = Number(process.env.LIMITE_DEMO_MINUTOS || 8); // uma demo que passa disso é interrompida
const ATRASO_VALVE_MS = 3 * 86400e3; // até 3 dias depois da partida, "sem demo" é atraso da Valve: tentamos de novo, sem desistir
const inicio = Date.now();
// o log do GitHub Actions é PÚBLICO: tudo que sai nele passa por aqui e perde endereços, ids da Steam e códigos
const limpar = (x) => (typeof x === 'string' ? x
  .replace(/https?:\/\/\S+/g, '[endereço]')
  .replace(/CSGO(-[A-Za-z0-9]{5}){5}/g, '[código]')
  .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{5}-[A-Z0-9]{4}\b/g, '[código]')
  .replace(/\d{9,}/g, '#') : x);
const log = (...a) => console.log(...a.map(limpar));
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const comTempo = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

async function worker(caminho, opcoes = {}) {
  const r = await fetch(WORKER + caminho, { ...opcoes, headers: { 'x-robo': ROBO, 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`Worker respondeu ${r.status} em ${caminho}`);
  return r.json();
}

console.log(`Leitor de demos: demoparser2 ${VERSAO_LEITOR}`);
const fontes = await worker('/interno/fontes');
log(`Pessoas com leitura ligada: ${fontes.length}`);
if (!fontes.length) process.exit(0);

// 1) quais partidas novas cada pessoa tem (a Steam entrega o código da seguinte a partir do último conhecido)
async function proximoCodigo(f, conhecido) {
  const u = new URL('https://api.steampowered.com/ICSGOPlayers_730/GetNextMatchSharingCode/v1');
  u.search = new URLSearchParams({ key: STEAM_API_KEY, steamid: f.steam64, steamidkey: f.codigo_auth, knowncode: conhecido });
  const r = await fetch(u);
  if (r.status === 202) return { fim: true };
  if (r.status === 412 || r.status === 403) return { erro: 'Código de autenticação recusado pela Steam. Gere outro e cole de novo no site.' };
  if (!r.ok) throw new Error(`API da Steam ${r.status}`);
  const n = (await r.json())?.result?.nextcode;
  return !n || n === 'n/a' ? { fim: true } : { codigo: n };
}
// número da partida dentro do código. Código estragado devolve null, em vez de derrubar o robô para todo mundo
// o código também não pode carregar um número maior que o de uma partida de verdade (seria um segundo nome para a mesma partida)
const LETRAS = 'ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789';
const cabe = (codigo) => { let n = 0n; for (const c of [...codigo.replace(/CSGO|-/g, '')].reverse()) { const i = LETRAS.indexOf(c); if (i < 0) return false; n = n * 57n + BigInt(i); } return n < 1n << 144n; };
const idDe = (codigo) => { try { return cabe(codigo) ? String(decodeMatchShareCode(codigo).matchId) : null; } catch { return null; } };
const pessoas = []; // { f, ini, fila:[codigo...], erro }  ini = a partida do código colado, enquanto não entra
async function buscarFila(f) {
  const p = { f, ini: null, fila: [], erro: null };
  // na primeira leitura de cada pessoa, entra também a partida do próprio código colado (é o começo do histórico)
  // se ela ainda não tem demo, o Worker guarda e devolve em "pendente" até entrar (a fila das seguintes anda normalmente)
  p.ini = (f.primeira || process.env.INCLUIR_INICIAL === 'sim') ? f.ultimo_codigo : (f.pendente || null);
  if (p.ini && !idDe(p.ini)) p.ini = null;
  if (!idDe(f.ultimo_codigo)) { p.erro = 'Confira o código da partida e cole de novo no site.'; return p; }
  try {
    let atual = f.ultimo_codigo;
    while (p.fila.length < POR_PESSOA) {
      const x = await proximoCodigo(f, atual);
      if (x.erro) { p.erro = x.erro; break; }
      if (x.fim || !idDe(x.codigo)) break;
      p.fila.push(x.codigo); atual = x.codigo;
    }
    if (p.erro) p.ini = null; // a Steam recusou o código da pessoa: não lê a partida colada
  } catch (e) { p.erro = 'Não deu para consultar a Steam agora.'; log('aviso:', e.message); }
  return p;
}
{ // 5 pessoas por vez, para a consulta não atrasar quando houver muita gente
  const resp = new Array(fontes.length);
  let i = 0;
  await Promise.all(Array.from({ length: 5 }, async () => { while (i < fontes.length) { const k = i++; resp[k] = await buscarFila(fontes[k]); } }));
  pessoas.push(...resp);
}
// todos recusados de uma vez: o defeito é da chave do Ranko, não do código de cada pessoa. Não avisa ninguém e termina com erro
if (pessoas.length >= 3 && pessoas.every((p) => /recusado/.test(p.erro || ''))) { console.error('A Steam recusou a chave do Ranko (STEAM_API_KEY). Nada foi alterado.'); process.exit(1); }
const total = pessoas.reduce((a, p) => a + p.fila.length + (p.ini ? 1 : 0), 0);
log(`Partidas novas encontradas: ${total}`);

const avancos = new Map(); // steam64 -> { ultimo_codigo, erro }
for (const p of pessoas) avancos.set(p.f.steam64, { steam64: p.f.steam64, ultimo_codigo: null, erro: p.erro, visto: p.f.visto }); // visto = hora em que o servidor passou a lista: se a pessoa colar outro código depois, ele ignora este avanço
// quem tem o plano individual também tem o rating Premier lido (mesmo sem partida nova)
const querRating = fontes.filter((f) => f.quer_rating);
if (!total && !querRating.length) {
  await worker('/interno/partidas', { method: 'POST', body: JSON.stringify({ partidas: [], avancos: [...avancos.values()] }) });
  log('Nada novo. Fim.');
  process.exit(0);
}

// 2) a mesma partida pode estar na fila de várias pessoas: baixamos uma vez só
const porPartida = new Map(); // matchId -> { codigo, donos: [[steam64, posição na fila]] }
for (const p of pessoas) [p.ini, ...p.fila].forEach((codigo, k) => {
  if (!codigo) return;
  const id = idDe(codigo), i = k - 1; // a partida do código colado fica na posição -1, a mais antiga
  if (!porPartida.has(id)) porPartida.set(id, { id, codigo, codigos: [], donos: [] });
  const pt = porPartida.get(id);
  // o mesmo jogo pode vir com códigos diferentes: os que a Steam entregou vêm antes dos colados à mão
  if (!pt.codigos.includes(codigo)) i >= 0 ? pt.codigos.unshift(codigo) : pt.codigos.push(codigo);
  pt.donos.push([p.f.steam64, i]);
});

// 3) login da conta-robô
const steam = new SteamUser({ renewRefreshTokens: false }); // renovar sozinho trocaria o token sem ninguém guardar o novo, e o robô parava
try { const d = Math.floor((JSON.parse(Buffer.from(REFRESH.split('.')[1], 'base64url')).exp * 1000 - Date.now()) / 86400e3); if (d < 30) log(`ATENÇÃO: o acesso da conta Ranko na Steam vence em ${d} dia(s). Gere outro e troque o STEAM_REFRESH_TOKEN.`); } catch { /* token em outro formato */ }
const csgo = new GlobalOffensive(steam);
steam.on('error', (e) => { console.error('ERRO Steam:', limpar(String((e && e.message) || e))); process.exit(1); });
const logado = new Promise((res) => steam.once('loggedOn', res));
const noGC = new Promise((res) => csgo.once('connectedToGC', res));
steam.logOn({ refreshToken: REFRESH });
await comTempo(logado, 60000, 'não conseguiu entrar na Steam (o token de renovação pode ter expirado)');
steam.gamesPlayed([730]);
await comTempo(noGC, 90000, 'não conectou ao servidor do CS2');
log('✔ conta-robô conectada');

function acharUrlDemo(obj, vistos = new Set()) {
  if (!obj || typeof obj !== 'object' || vistos.has(obj)) return null;
  vistos.add(obj);
  for (const v of Object.values(obj)) {
    if (typeof v === 'string' && /\.dem(\.bz2)?$/i.test(v)) return v;
    const f = acharUrlDemo(v, vistos);
    if (f) return f;
  }
  return null;
}
// rating de cada jogador que a Valve informa junto com a partida (reserva do servidor): conta Steam -> ranking
function rankingsDaPartida(m) {
  const out = new Map();
  try {
    for (const r of (Array.isArray(m && m.roundstatsall) ? m.roundstatsall : [])) {
      for (const x of ((r && r.reservation && r.reservation.rankings) || [])) {
        const acc = Number(x && x.account_id);
        if (acc && !out.has(acc)) out.set(acc, x);
      }
    }
  } catch { /* sem rankings */ }
  return out;
}
// o placar já vem junto com o endereço? Só sim ou não: o log é público. O tipo do jogo sai em hexadecimal (é um código de mapa, não identifica ninguém)
function placarVeio(m) {
  try {
    const L = Array.isArray(m.roundstatsall) ? m.roundstatsall : [], f = L[L.length - 1] || {}, tem = (x) => (Array.isArray(x) && x.length >= 10 ? 'sim' : 'não');
    const pl = Array.isArray(f.team_scores) ? f.team_scores.map(Number) : [], res = L.map((r) => r && r.reservation).find((r) => r && r.account_ids && r.account_ids.length) || {};
    const w = m.watchablematchinfo || {};
    return `placar ${pl.length === 2 && pl[0] + pl[1] > 0 ? 'sim' : 'não'}, jogadores ${(res.account_ids || []).length}, abates ${tem(f.kills)}, mortes ${tem(f.deaths)}, assistências ${tem(f.assists)}, mapa ${w.game_map ? 'sim' : 'não'}, tipo ${(Number(res.game_type) || 0).toString(16)}`;
  } catch { return 'não deu para ver'; }
}
// placar antecipado: abates, mortes e assistências dos 10 jogadores, na ordem da Valve (os 5 primeiros são um time, os 5 últimos o outro)
function lerPrevia(m) {
  try {
    const L = Array.isArray(m.roundstatsall) ? m.roundstatsall : [], f = L[L.length - 1], pl = ((f && f.team_scores) || []).map(Number);
    const contas = (L.map((r) => r && r.reservation && r.reservation.account_ids).find((x) => Array.isArray(x) && x.length === 10) || []).map(Number);
    if (contas.length !== 10 || pl.length !== 2 || !(pl[0] + pl[1] > 0)) return null;
    const n = (x, i) => (Array.isArray(x) && Number.isInteger(Number(x[i])) ? Number(x[i]) : null);
    const jog = contas.map((c, i) => ({ id: c > 0 ? String(76561197960265728n + BigInt(c)) : '', eq: i < 5 ? 0 : 1, k: n(f.kills, i), d: n(f.deaths, i), a: n(f.assists, i) }));
    return jog.every((x) => x.k !== null && x.d !== null && x.a !== null) ? { placar: pl, jog } : null;
  } catch { return null; }
}
// depois de ler a gravação: o placar antecipado estava certo? (só sim ou não, que o log é público)
function previaBate(pv, r) {
  const c = r.completas && r.completas[0];
  if (!c || !Array.isArray(c.jog)) return 'sem quadro';
  const de = new Map(c.jog.map((x) => [String(x.id), x])), eu = pv.jog.filter((x) => de.has(x.id));
  const lado = eu.every((x) => pv.placar[x.eq] === c.placar[de.get(x.id).eq]), num = eu.filter((x) => { const y = de.get(x.id); return y.k === x.k && y.d === x.d && y.a === x.a; }).length;
  return `placar do lado certo ${lado ? 'sim' : 'não'}, números iguais ${num} de ${eu.length}`;
}
// só baixa de endereços da Valve/Steam (a mesma regra da leitura normal)
const DEMO_HOST = (u) => /^https?:\/\/[a-z0-9.-]+\.(valve\.net|steamcontent\.com|steamserver\.net|steamcdn-a\.akamaihd\.net)\//i.test(u);
let esperandoValve = 0; // pedidos de endereço em aberto
let valveRespondeu = 0; // respostas recebidas: com a Valve muda, nenhuma partida é dada como expirada
csgo.on('disconnectedFromGC', () => { valveRespondeu = 0; });
function urlDaDemo(codigo, id, prazo = 45000) {
  let solta = () => {};
  esperandoValve++;
  return comTempo(new Promise((res) => {
    const aoReceber = (matches) => {
      const L = matches || [];
      if (L.length) valveRespondeu++;
      // a resposta tem que ser desta partida, sempre
      const m = L.find((x) => String(x.matchid) === id);
      const url = acharUrlDemo(m);
      if (url) res({ url, horario: Number(m.matchtime) ? Number(m.matchtime) * 1000 : Date.now(), rkGC: rankingsDaPartida(m), resumo: placarVeio(m), previa: lerPrevia(m) });
    };
    solta = () => csgo.removeListener('matchList', aoReceber);
    csgo.on('matchList', aoReceber);
    csgo.requestGame(codigo);
  }), prazo, 'SEM_RESPOSTA').finally(() => { solta(); esperandoValve--; });
}

// 4) leitura das partidas novas
mkdirSync('saida', { recursive: true });
const ruins = new Map(); // matchId -> 'indisponivel' | 'falha'
const total1 = porPartida.size;
// fila justa: primeiro a partida mais nova de cada pessoa, depois a segunda mais nova, e assim por diante
const filaDe = new Map(pessoas.map((p) => [p.f.steam64, p.fila.length]));
const vez = (pt) => Math.min(...pt.donos.map(([s, i]) => filaDe.get(s) - 1 - i));
const ordem = [...porPartida.values()].sort((a, b) => vez(a) - vez(b));

// baixa contando os bytes: para no limite mesmo que o servidor não diga o tamanho
async function baixarAte(r, max) {
  const partes = []; let n = 0;
  for await (const x of r.body) { n += x.length; if (n > max) throw new Error('DEMO_GRANDE_DEMAIS'); partes.push(x); }
  return Buffer.concat(partes);
}
// lê uma demo em outro processo, sem nenhum segredo no ambiente dele
function lerEmProcesso(pt, n, dados) {
  return new Promise((res) => {
    const ped = `saida/pedido${n}.json`, saida = `saida/resposta${n}.json`;
    writeFileSync(ped, JSON.stringify({ n, de: total1, id: pt.id, codigo: pt.codigo, url: dados.url, horario: dados.horario, rk: [...dados.rkGC], ids: fontes.map((f) => f.steam64), saida }));
    const amb = { ...process.env };
    for (const k of ['STEAM_API_KEY', 'STEAM_REFRESH_TOKEN', 'ROBO_SECRET', 'WORKER_URL', 'GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY']) delete amb[k];
    const p = spawn(process.execPath, [...process.execArgv, 'ler-uma.mjs', ped], { env: amb, stdio: ['ignore', 'pipe', 'ignore'] });
    let texto = '', lento = false;
    p.stdout.on('data', (d) => { if (texto.length < 40000) texto += d; });
    const relogio = setTimeout(() => { lento = true; p.kill('SIGKILL'); }, LIMITE_DEMO_MIN * 60000);
    const fim = (x) => { clearTimeout(relogio); for (const a of [ped, saida, `saida/p${n}.dem`, `saida/p${n}.dem.bz2`]) rmSync(a, { force: true }); res({ ...x, texto }); };
    p.on('error', () => fim({ erro: 'não abriu o leitor' }));
    p.on('close', (cod, sinal) => {
      if (lento) return fim({ erro: 'demorou demais' });
      try { fim(JSON.parse(readFileSync(saida, 'utf8'))); } catch { fim({ erro: `o leitor caiu (${sinal || cod})` }); }
    });
  });
}
// até onde a fila de cada pessoa pode andar: para na primeira partida que ainda não foi gravada
function pontoDaFila(p) {
  let ultimo = null;
  for (const codigo of p.fila) {
    const id = idDe(codigo);
    if (!porPartida.get(id).ok && ruins.get(id) !== 'indisponivel') break;
    ultimo = codigo;
  }
  return ultimo;
}
// a partida do código colado: enquanto não entrar (e a Valve ainda puder liberar), continua guardada
const comPendente = (p, a) => {
  if (!p.ini) return a;
  const id = idDe(p.ini);
  return { ...a, pendente: porPartida.get(id).ok || ruins.get(id) === 'indisponivel' ? null : p.ini };
};
// entrega uma partida ao Worker (uma por vez, com 3 tentativas). A fila só anda depois que ele confirma.
let vezDeEntregar = Promise.resolve(), semServidor = 0;
async function comInsistencia(caminho, corpo) {
  for (let i = 0; ; i++) {
    try { return await worker(caminho, { method: 'POST', body: JSON.stringify(corpo) }); }
    catch (e) { if (i >= 2) throw e; await espera(i ? 6000 : 2000); }
  }
}
function entregar(pt, r) {
  const f = vezDeEntregar.then(async () => {
    pt.ok = true;
    const andou = pessoas.filter((p) => pt.donos.some(([s]) => s === p.f.steam64)).map((p) => comPendente(p, { steam64: p.f.steam64, ultimo_codigo: pontoDaFila(p), erro: p.erro, visto: p.f.visto })).filter((a) => a.ultimo_codigo || 'pendente' in a);
    try { await comInsistencia('/interno/partidas', { partidas: r.partidas, completas: r.completas, analises: r.analises, codigos: r.codigos, ratings: [], avancos: andou }); }
    catch (e) { pt.ok = false; semServidor++; throw new Error('o servidor não recebeu'); }
    // lugares vão à parte: se falhar, a releitura tenta de novo depois
    if (r.lugares.length) await worker('/interno/lugares', { method: 'POST', body: JSON.stringify({ lugares: r.lugares }) }).catch(() => log('  (lugares não gravados agora: a releitura tenta depois)'));
  });
  vezDeEntregar = f.catch(() => {});
  return f;
}
const seg = (ms) => Math.round((ms || 0) / 1000);
const tempos = [];
const naPorta = []; // partidas novas que a Valve ainda não liberou
async function cuidar(pt, n, prontos = null) {
  const t0 = Date.now();
  let horario = 0, dados = prontos;
  try {
    if (!dados) for (const [k, c] of pt.codigos.slice(0, 3).entries()) {
      try { dados = await urlDaDemo(c, pt.id, k ? 15000 : 45000); pt.codigo = c; break; }
      catch (e) { if (k + 1 >= Math.min(3, pt.codigos.length)) throw e; }
    }
    horario = dados.horario;
    const tEnd = Date.now() - t0;
    if (!prontos) log(`  Partida ${n}: a Valve já mandou: ${dados.resumo}.`);
    { const g = [...dados.rkGC.values()], q = (f) => g.filter((x) => Number(x && x[f]) >= 1000).length;
      log(`  Partida ${n}: Premier Rating mandado pela Valve antes da gravação: ${q('rank_id')} de 10, com o ganho previsto ${q('rank_if_win')}, com a mudança ${g.filter((x) => Number(x && x.rank_change)).length}.`); }
    // o placar vai na frente, sem segurar a leitura. Se falhar, a partida entra do jeito normal
    if (!prontos && !CONFERIR && dados.previa && horario && Date.now() - horario < PREVIA_IDADE_MS)
      worker('/interno/previa', { method: 'POST', body: JSON.stringify({ previa: { partida: pt.id, t: horario, ...dados.previa } }) }).then((x) => log(x && (x.ok === 'ok' || x.ok === true) ? `  Partida ${n}: placar no site ${seg(Date.now() - t0)} s depois de achar a partida.` : `  Partida ${n}: placar antecipado não aproveitado (${limpar(String((x && x.ok) || '?')).slice(0, 20)}).`), () => log(`  Partida ${n}: o placar antecipado não foi aceito (a partida segue normal).`));
    const r = await lerEmProcesso(pt, n, dados);
    if (r.texto) process.stdout.write(r.texto.split('\n').map(limpar).join('\n'));
    if (r.erro) throw new Error(r.erro);
    if (dados.previa) log(`  Partida ${n}: placar antecipado x gravação: ${previaBate(dados.previa, r)}.`);
    if (!CONFERIR) await entregar(pt, r); else pt.ok = true;
    tempos.push(Date.now() - t0);
    log(`  Partida ${n}: endereço ${seg(tEnd)} s, download ${seg(r.tempo.baixar)} s, leitura ${seg(r.tempo.ler)} s, total ${seg(Date.now() - t0)} s. ${CONFERIR ? 'Conferência: nada gravado.' : `No site ${Math.round((Date.now() - horario) / 60000)} min depois do horário da partida.`}`);
  } catch (e) {
    const msg = String((e && e.message) || e), semDemo = msg === 'DEMO_INDISPONIVEL' || msg === 'SEM_RESPOSTA';
    if (msg === 'DEMO_INDISPONIVEL' && !CONFERIR && horario && Date.now() - horario < PORTA_IDADE_MS) {
      ruins.set(pt.id, 'falha');
      naPorta.push({ pt, n, dados });
      if (!prontos) log(`  Partida ${n}: a gravação ainda não foi liberada. Espero e pergunto de novo.`);
      return;
    }
    // sem demo: se a partida é recente, a Valve pode estar atrasada. Sem resposta e sem data, vale para a última partida da pessoa.
    const recente = horario ? Date.now() - horario < ATRASO_VALVE_MS : vez(pt) === 0 || !valveRespondeu;
    ruins.set(pt.id, semDemo && !recente ? 'indisponivel' : 'falha');
    if (semDemo && !recente && !CONFERIR) worker('/interno/previa', { method: 'POST', body: JSON.stringify({ fora: [pt.id] }) }).catch(() => {});
    // o motivo vai para o log sem endereços nem números longos (códigos e ids), que o log é público
    const motivo = msg.replace(/https?:\/\/\S+/g, '[endereço]').replace(/\d{9,}/g, '#').replace(/\s+/g, ' ').slice(0, 110);
    log(`✖ partida ${n}/${total1}: ${!semDemo ? 'falhou (' + motivo + '), tentamos de novo na próxima' : recente ? 'a Valve ainda não liberou a demo, tentamos de novo na próxima' : 'demo indisponível (expirou)'}`);
  }
}
{
  let i = 0, avisou = false;
  await Promise.all(Array.from({ length: Math.min(LEITURAS, total1) }, async () => {
    while (i < ordem.length) {
      if ((Date.now() - inicio) / 60000 > LIMITE_MIN) { if (!avisou) log('Tempo acabando: o resto fica para a próxima execução.'); avisou = true; return; }
      const k = i++;
      await cuidar(ordem[k], k + 1);
    }
  }));
}
// a gravação já está lá? Só pergunta, sem baixar. Qualquer resposta estranha (como "vá mais devagar") encerra a espera
async function gravacaoPronta(url) {
  if (!DEMO_HOST(url)) return 'parar';
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    return r.ok ? 'sim' : r.status === 404 || r.status === 403 ? 'nao' : 'parar';
  } catch { return 'nao'; }
}
const tPorta = Date.now();
for (let v = 0; v < PORTA_VEZES && naPorta.length && (Date.now() - inicio) / 60000 < LIMITE_MIN; v++) {
  await espera(PORTA_MS);
  for (const x of naPorta.splice(0)) {
    const r = await gravacaoPronta(x.dados.url);
    if (r === 'sim') { log(`  Partida ${x.n}: gravação liberada depois de ${seg(Date.now() - tPorta)} s de espera.`); await cuidar(x.pt, x.n, x.dados); }
    else if (r === 'nao') naPorta.push(x);
    else log(`  Partida ${x.n}: a Valve pediu para parar de perguntar. Fica para a próxima.`);
  }
}
for (const x of naPorta) log(`✖ partida ${x.n}/${total1}: a Valve ainda não liberou a demo, tentamos de novo na próxima`);
if (total1) log(`Leitura: ${tempos.length} de ${total1} partida(s), ${LEITURAS} por vez, em ${seg(Date.now() - inicio)} s desde o começo.`);
if (CONFERIR) { log('Conferência concluída. Nada foi gravado e a fila não andou.'); steam.logOff(); await espera(500); process.exit(0); }
for (const p of pessoas) avancos.set(p.f.steam64, comPendente(p, { ...avancos.get(p.f.steam64), ultimo_codigo: pontoDaFila(p) }));

// 5) amizades e rating Premier. Vêm depois das partidas, para não atrasar ninguém.

// Amizades com a conta-robô: o rating só é lido de quem é amigo. Aceita convite de quem já entrou no painel e
// convida (no máximo 5 por execução) quem ligou a leitura e ainda não é amigo. Nunca imprime ids.
const REL = SteamUser.EFriendRelationship;
const estados = {};
try {
  await espera(5000); // a lista de amigos chega logo depois do login
  const conhecidos = new Set(((await worker('/interno/conhecidos')) || []).map(String));
  let aceitos = 0, convites = 0, semConvite = false;
  for (const [id, rel] of Object.entries(steam.myFriends || {})) {
    if (Number(rel) === REL.RequestRecipient && conhecidos.has(id)) {
      try { await steam.addFriend(id); aceitos++; await espera(1000); } catch (e) { log('  (não aceitou um convite:', String((e && e.message) || e).slice(0, 80), ')'); }
    }
  }
  if (aceitos) await espera(3000);
  for (const f of fontes) {
    const rel = Number((steam.myFriends || {})[f.steam64] || 0);
    if (rel === REL.Friend) estados[f.steam64] = 'amigo';
    else if (rel === REL.RequestInitiator) estados[f.steam64] = 'convidado';
    else if (rel === REL.None && conhecidos.has(String(f.steam64)) && convites < 5 && !semConvite) {
      try { await steam.addFriend(f.steam64); convites++; estados[f.steam64] = 'convidado'; await espera(1500); }
      catch (e) {
        const msg = String((e && e.message) || e);
        estados[f.steam64] = 'nenhum';
        // demora da Steam não é bloqueio: segue para a próxima pessoa (o estado real aparece na próxima rodada)
        if (!/timed out|timeout/i.test(msg)) semConvite = true;
        log('  (a conta-robô não conseguiu enviar convite:', msg.slice(0, 80), ')');
      }
    } else estados[f.steam64] = 'nenhum';
  }
  await worker('/interno/amizades', { method: 'POST', body: JSON.stringify({ estados }) });
  log(`Amizades: ${aceitos} convite(s) aceito(s), ${convites} enviado(s)`);
} catch (e) { log('aviso (amizades):', String((e && e.message) || e).slice(0, 120)); }

// rating: quem acabou de jogar sempre; dos outros, até 20 por execução, em rodízio (todo mundo é lido várias vezes por dia)
const jogou = querRating.filter((f) => filaDe.get(f.steam64) > 0 || f.primeira), outros = querRating.filter((f) => !filaDe.get(f.steam64) && !f.primeira);
const giro = outros.length > 20 ? (Math.floor(Date.now() / 900000) * 20) % outros.length : 0;
const querem = [...jogou, ...[...outros.slice(giro), ...outros.slice(0, giro)].slice(0, 20)];
// Rating Premier (só de quem tem o plano individual). Nunca imprime o número: o log do GitHub é público.
const ratings = [];
function rankingsDe(perfil) {
  // junta todas as entradas de ranking (rank_type_id + rank_id) que a Valve devolveu no perfil
  const achados = [];
  (function varrer(o, d = 0) {
    if (!o || typeof o !== 'object' || d > 4) return;
    if (Array.isArray(o)) { o.forEach((x) => varrer(x, d + 1)); return; }
    if ('rank_type_id' in o && 'rank_id' in o) achados.push(o);
    Object.values(o).forEach((x) => varrer(x, d + 1));
  })(perfil);
  return achados;
}
function premierDe(perfil) {
  const p = rankingsDe(perfil).find((x) => Number(x.rank_type_id) === 11);
  return p ? Number(p.rank_id) : null;
}
const DEP = process.env.DEPURAR_RATING === 'sim';
async function perfilDe(f) {
  // a Valve só responde para amigo da conta Ranko; quem ainda não é amigo é pulado (sem esperar o tempo limite)
  const lista = steam.myFriends || {};
  const amigo = lista[f.steam64] === SteamUser.EFriendRelationship.Friend;
  if (Object.keys(lista).length && !amigo) return 'nao_amigo';
  if (DEP) log(`  (rating: amizade com a conta-robô: ${amigo ? 'SIM' : 'não confirmada'})`);
  try {
    const perfil = await comTempo(new Promise((res) => { csgo.requestPlayersProfile(f.steam64, res); }), 30000, 'sem resposta da Valve em 30 s');
    if (DEP) log('  (rating: a Valve respondeu ao pedido)');
    return perfil || {};
  } catch (e) {
    if (DEP) log(`  (rating: o pedido falhou: ${String((e && e.message) || e).slice(0, 120)})`);
    return null;
  }
}
let naoAmigos = 0;
for (const f of querem) {
  const perfil = await perfilDe(f);
  if (perfil === 'nao_amigo') { naoAmigos++; continue; }
  if (!perfil) log('  (rating indisponível para uma pessoa)');
  else {
    const rt = premierDe(perfil);
    if (Number.isInteger(rt) && rt > 0) ratings.push({ steam64: f.steam64, rating: rt });
    else if (DEP) log('  (rating: o perfil não trouxe entrada Premier. Campos:', Object.keys(perfil).join(', '), '| tipos de ranking:', rankingsDe(perfil).map((x) => x.rank_type_id).join(', ') || 'nenhum', ')');
  }
  await espera(1500);
}
if (naoAmigos) log(`  (${naoAmigos} pessoa(s) ainda não são amigas da conta Ranko: sem rating)`);

await comInsistencia('/interno/partidas', { partidas: [], ratings, avancos: [...avancos.values()] });
log(`Entregue: ${tempos.length} partida(s) nova(s).`);

// 6) lugares: envia os de hoje e relê, aos poucos, partidas já lidas que ainda têm demo na Valve.
// Vem DEPOIS de tudo: não toca em estatísticas, pontos nem na fila, e um erro aqui não derruba a execução.
const RELER_MIN = Number(process.env.RELER_MINUTOS || 3);
try {
  const jaFoi = new Set(porPartida.keys());
  const faltam = ((await worker('/interno/reler')) || []).filter((x) => !jaFoi.has(String(x.partida)));
  const t0 = Date.now();
  let ok = 0, sem = 0, erro = 0;
  for (const x of faltam) {
    if ((Date.now() - t0) / 60000 > RELER_MIN || (Date.now() - inicio) / 60000 > LIMITE_MIN) break;
    const envio = { lugares: [], sem: [], falhou: [] };
    const arq = 'saida/reler.dem';
    try {
      const { url } = await urlDaDemo(x.codigo, String(x.partida), 12000); // a Valve responde em 1 ou 2 s quando a demo existe
      if (!DEMO_HOST(url)) throw new Error('DEMO_ENDERECO_ESTRANHO');
      const r = await fetch(url);
      if (r.url && !DEMO_HOST(r.url)) throw new Error('DEMO_ENDERECO_ESTRANHO');
      if (r.status === 404 || r.status === 403) throw new Error('DEMO_INDISPONIVEL');
      if (!r.ok) throw new Error(`download ${r.status}`);
      if (Number(r.headers.get('content-length') || 0) > 600e6) throw new Error('DEMO_GRANDE_DEMAIS');
      const bz = /\.bz2$/i.test(url);
      writeFileSync(bz ? arq + '.bz2' : arq, await baixarAte(r, 600e6));
      if (bz) execFileSync('bunzip2', ['-f', arq + '.bz2'], { timeout: 120000 });
      const L = await comTempo(lerLugares(arq), 120000, 'demorou demais');
      envio.lugares.push({ partida: String(x.partida), t: x.t, ...empacotar(L) });
      log(`  Releitura: ${resumoLugares(L)}`);
      ok++;
    } catch (e) {
      const m = String((e && e.message) || e);
      if (m === 'SEM_RESPOSTA') { log('  (a Valve não respondeu: a releitura para aqui, sem contar tentativa)'); break; }
      if (m === 'DEMO_INDISPONIVEL') {
        envio.sem.push(String(x.partida)); sem++;
        // partida com mais de 5 dias e sem demo não volta: conta como definitiva, para não perguntar de novo (2 + 1 = 3 tentativas)
        if (Date.now() - x.t > 5 * 86400e3) envio.falhou.push(String(x.partida));
      }
      else { envio.falhou.push(String(x.partida)); erro++; log('  (releitura falhou:', m.replace(/\s+/g, ' ').slice(0, 80), ')'); }
    } finally { rmSync(arq, { force: true }); rmSync(arq + '.bz2', { force: true }); }
    await worker('/interno/lugares', { method: 'POST', body: JSON.stringify(envio) });
  }
  log(`Releitura de lugares: ${ok} feita(s), ${sem} sem demo, ${erro} com falha.`);
} catch (e) { log('Releitura de lugares: não rodou desta vez (' + String((e && e.message) || e).slice(0, 80) + ')'); }
steam.logOff();
await espera(500);
process.exit(semServidor ? 1 : 0); // servidor fora do ar: a execução fica vermelha no GitHub
