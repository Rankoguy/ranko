// Robô de leitura de demos: para cada pessoa que ligou a leitura no site, busca as partidas novas,
// baixa a demo, conta os números e manda só as estatísticas para o Worker. Nunca imprime apelidos nem códigos.
import SteamUser from 'steam-user';
import GlobalOffensive from 'globaloffensive';
import { decodeMatchShareCode } from 'csgo-sharecode';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const dpLib = require('@laihoe/demoparser2');
// leitor em uso: o demoparser2 primeiro; quando ele não abrir a demo, o cs2parser (reserva)
let { parseEvent, parseTicks, parseHeader } = dpLib;
let libAtual = dpLib;
function usar(lib) { libAtual = lib; ({ parseEvent, parseTicks, parseHeader } = lib); }
import { lerEventos, calcular, compactar } from './analise.mjs';
import { lerComCs2 } from './leitor-cs2.mjs';
import { lerLugares, resumoLugares, empacotar } from './lugares.mjs';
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
const pessoas = []; // { f, fila:[codigo...], erro }
for (const f of fontes) {
  const p = { f, fila: [], erro: null };
  // na primeira leitura de cada pessoa, entra também a partida do próprio código colado (é o começo do histórico)
  if (f.primeira || process.env.INCLUIR_INICIAL === 'sim') p.fila.push(f.ultimo_codigo);
  try {
    let atual = f.ultimo_codigo;
    while (p.fila.length < POR_PESSOA) {
      const x = await proximoCodigo(f, atual);
      if (x.erro) { p.erro = x.erro; break; }
      if (x.fim) break;
      p.fila.push(x.codigo); atual = x.codigo;
    }
  } catch (e) { p.erro = 'Não deu para consultar a Steam agora.'; log('aviso:', e.message); }
  pessoas.push(p);
}
const total = pessoas.reduce((a, p) => a + p.fila.length, 0);
log(`Partidas novas encontradas: ${total}`);

const avancos = new Map(); // steam64 -> { ultimo_codigo, erro }
for (const p of pessoas) avancos.set(p.f.steam64, { steam64: p.f.steam64, ultimo_codigo: null, erro: p.erro });
// quem tem o plano individual também tem o rating Premier lido (mesmo sem partida nova)
const querRating = fontes.filter((f) => f.quer_rating);
if (!total && !querRating.length) {
  await worker('/interno/partidas', { method: 'POST', body: JSON.stringify({ partidas: [], avancos: [...avancos.values()] }) });
  log('Nada novo. Fim.');
  process.exit(0);
}

// 2) a mesma partida pode estar na fila de várias pessoas: baixamos uma vez só
const porPartida = new Map(); // matchId -> { codigo, donos: [[steam64, posição na fila]] }
for (const p of pessoas) p.fila.forEach((codigo, i) => {
  const id = String(decodeMatchShareCode(codigo).matchId);
  if (!porPartida.has(id)) porPartida.set(id, { id, codigo, donos: [] });
  porPartida.get(id).donos.push([p.f.steam64, i]);
});

// 3) login da conta-robô
const steam = new SteamUser({ renewRefreshTokens: true });
const csgo = new GlobalOffensive(steam);
steam.on('error', (e) => { console.error('ERRO Steam:', limpar(String((e && e.message) || e))); process.exit(1); });
const logado = new Promise((res) => steam.once('loggedOn', res));
const noGC = new Promise((res) => csgo.once('connectedToGC', res));
steam.logOn({ refreshToken: REFRESH });
await comTempo(logado, 60000, 'não conseguiu entrar na Steam (o token de renovação pode ter expirado)');
steam.gamesPlayed([730]);
await comTempo(noGC, 90000, 'não conectou ao servidor do CS2');
log('✔ conta-robô conectada');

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
    else if (rel === REL.None && convites < 5 && !semConvite) {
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
for (const f of querRating) {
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
log(`Ratings lidos: ${ratings.length} de ${querRating.length - naoAmigos}`);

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
// modo da partida pelo tipo de ranking (11 = Premier, 6 = competitivo, 7 = Wingman), somando o que a demo e a Valve informam.
// Empate ou nenhum tipo conhecido: sem modo (a partida conta como antes). Sem tipo e com 4 jogadores ou menos: Wingman.
const MODO_POR_TIPO = { 11: 'p', 6: 'c', 7: 'w' };
const NOME_MODO = { p: 'Premier', c: 'competitivo', w: 'Wingman' };
function modoDaPartida(tipos, rkGC, linhas) {
  const conta = {};
  for (const [k, v] of Object.entries(tipos || {})) { const m = MODO_POR_TIPO[Number(k)]; if (m) conta[m] = (conta[m] || 0) + (Number(v) || 0); }
  if (rkGC && typeof rkGC.values === 'function') for (const g of rkGC.values()) { const m = MODO_POR_TIPO[Number(g && g.rank_type_id)]; if (m) conta[m] = (conta[m] || 0) + 1; }
  const L = Object.entries(conta).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (!L.length) return Number(linhas) > 0 && Number(linhas) <= 4 ? 'w' : null;
  if (L.length > 1 && L[0][1] === L[1][1]) return null;
  return L[0][0];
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
// só baixa de endereços da Valve/Steam (a mesma regra da leitura normal)
const DEMO_HOST = (u) => /^https?:\/\/[a-z0-9.-]+\.(valve\.net|steamcontent\.com|steamserver\.net|steamcdn-a\.akamaihd\.net)\//i.test(u);
function urlDaDemo(codigo, id, prazo = 45000) {
  let solta = () => {};
  return comTempo(new Promise((res) => {
    const aoReceber = (matches) => {
      const m = (matches || []).find((x) => String(x.matchid) === id) || (matches || [])[0];
      const url = acharUrlDemo(m);
      if (DEP && m) { // só nomes de campos (nunca valores): para descobrir se a Valve informa o modo e o rank da partida
        const ch = (o) => (o && typeof o === 'object' ? Object.keys(o).join(',') : '-');
        const ult = Array.isArray(m.roundstatsall) ? m.roundstatsall[m.roundstatsall.length - 1] : null;
        log('  (partida: campos', ch(m), '| última rodada:', ch(ult), '| reserva:', ch(ult && ult.reservation), ')');
      }
      if (url) { csgo.removeListener('matchList', aoReceber); res({ url, horario: Number(m.matchtime) ? Number(m.matchtime) * 1000 : Date.now(), rkGC: rankingsDaPartida(m) }); }
    };
    solta = () => csgo.removeListener('matchList', aoReceber);
    csgo.on('matchList', aoReceber);
    csgo.requestGame(codigo);
  }), prazo, 'DEMO_INDISPONIVEL').finally(() => solta());
}

// 4) números por jogador de uma demo (só para quem tem a leitura ligada)
function etapa(nome, fn) { try { return fn(); } catch (e) { throw new Error(`${nome}: ${String((e && e.message) || e)}`); } }
function estatisticas(arquivo, ids) {
  const fins = etapa('fim de rodada', () => parseEvent(arquivo, 'round_end'));
  const rounds = fins.length;
  if (!rounds) throw new Error('demo sem rodadas');
  // mortes: o número da rodada normalmente vem do jogo; se essa leitura falhar, contamos pelos fins de rodada
  let mortes;
  try { mortes = parseEvent(arquivo, 'player_death', ['team_num'], ['total_rounds_played']); }
  catch (e1) {
    mortes = etapa('mortes', () => parseEvent(arquivo, 'player_death', ['team_num']));
    const tf = fins.map((f) => f.tick || 0).sort((a, b) => a - b);
    for (const m of mortes) { let r = 0; while (r < tf.length && tf[r] < (m.tick || 0)) r++; m.total_rounds_played = r; }
  }
  let danos = etapa('dano', () => parseEvent(arquivo, 'player_hurt', ['team_num']));
  // conferência com o Leetify (19/11): (1) a rodada de cada morte vem do início da rodada (fim do congelamento), assim a morte
  // depois do fim da rodada fica na rodada em que aconteceu (antes ia para a seguinte e bagunçava 2K/3K, KAST e a última rodada);
  // (2) o aquecimento fica de fora; (3) o dano é limitado à vida que o jogador tinha (um tiro de AWP conta 100, não 400).
  let rodadaDe = (t) => { let r = 0; for (const f of fins) if ((f.tick || 0) < t) r++; return r; };
  try {
    const fz = parseEvent(arquivo, 'round_freeze_end').map((f) => f.tick || 0).filter(Boolean).sort((a, b) => a - b);
    const tf = fins.map((f) => f.tick || 0).sort((a, b) => a - b);
    const ini = tf.map((t) => { let x = null; for (const z of fz) if (z < t) x = z; return x; });
    if (ini.length && ini.every((x) => x != null)) {
      rodadaDe = (t) => { if (t < ini[0]) return -1; let r = 0; while (r + 1 < ini.length && ini[r + 1] <= t) r++; return r; };
      mortes = mortes.filter((m) => (m.tick || 0) >= ini[0]);
      for (const m of mortes) m.total_rounds_played = rodadaDe(m.tick || 0);
      danos = danos.filter((d) => (d.tick || 0) >= ini[0]);
    }
  } catch { /* sem o início das rodadas: fica a contagem do jogo */ }
  { const vida = new Map();
    for (const e of [...danos].sort((a, b) => (a.tick || 0) - (b.tick || 0))) {
      const ch = String(e.user_steamid) + '|' + rodadaDe(e.tick || 0), h = vida.has(ch) ? vida.get(ch) : 100, dm = Number(e.dmg_health) || 0;
      const hv = e.health != null && Number.isFinite(Number(e.health)) ? Math.max(0, Number(e.health)) : null;
      e._ef = Math.max(0, Math.min(dm, h, hv != null ? h - hv : dm));
      vida.set(ch, hv != null ? Math.min(hv, h) : h - e._ef);
    } }
  const cegos = etapa('cegueira', () => parseEvent(arquivo, 'player_blind', ['team_num']));
  const S = new Map(ids.map((id) => [id, { r: rounds, k: 0, d: 0, a: 0, hs: 0, dmg: 0, m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, ff: 0, fa: 0, fl: 0, fas: 0, he: 0, ot: 0, og: 0, um: null, w: null, awp: 0, sm: 0, eb: 0, tk: 0, ud: 0, v2: 1,
    // coleta v3 (14/11): precisão, granadas que funcionaram, rounds de 2+ abates vivo e o alastro em contagens
    v3: 1, tf: 0, ta: 0, heb: 0, mob: 0, ks2: 0, ffx: 0, fax: 0, hex: 0, uct: 0, ugn: 0,
    // coleta v4 (14/11): mira no modelo do Leetify. hc = acertos na cabeça; sp/sa = tiros em spray e os que acertaram;
    // csn/csb = primeiros tiros dados logo depois de andar e quantos deles saíram com o boneco já parado (contra-strafe)
    // coleta v5 (14/11, noite): definições do Leetify. hta/hc = acertos (sem escopeta) e na cabeça; ea/eh = tiros em
    // combate e os que acertaram; csn/csb = tiros de rifle/sniper em combate e os que saíram parado. vc = versão da coleta.
    v4: 1, v5: 1, vc: 15, hed: 0, mv: 0, v14: 0, v8: 1, vrd: 0, vsm: 0, hta: 0, hc: 0, sp: 0, sa: 0, csn: 0, csb: 0, ea: 0, eh: 0,
    _r: {}, _m: {}, _n: 0, _u: 0 }]));
  const primeira = new Map(); // rodada -> primeira morte
  const ordenadas = [...mortes].sort((a, b) => (a.tick || 0) - (b.tick || 0));
  for (const e of ordenadas) {
    const rd = e.total_rounds_played ?? 0;
    if (!primeira.has(rd) && e.attacker_steamid && e.attacker_steamid !== e.user_steamid) primeira.set(rd, e);
  }
  for (const [, e] of primeira) {
    const a = S.get(String(e.attacker_steamid)), v = S.get(String(e.user_steamid));
    if (e.attacker_team_num === e.user_team_num) continue;
    if (a) { a.ot++; a.og++; }
    if (v) v.ot++;
  }
  for (const e of mortes) {
    const v = S.get(String(e.user_steamid)); if (v) v.d++;
    const a = S.get(String(e.attacker_steamid));
    if (a && e.attacker_steamid !== e.user_steamid && e.attacker_team_num !== e.user_team_num) {
      a.k++; if (e.headshot) a.hs++;
      if (/awp/i.test(String(e.weapon))) a.awp++; // abates com a AWP (ajuda a sugerir a função)
      const rd = e.total_rounds_played ?? 0; a._r[rd] = (a._r[rd] || 0) + 1;
    }
    // coleta v8 (18/11): morreu para inimigo varado (o tiro atravessou parede/objeto) ou através da smoke
    if (v && e.attacker_steamid && e.attacker_steamid !== e.user_steamid && e.attacker_team_num !== e.user_team_num) {
      if (Number(e.penetrated) > 0) v.vrd++;
      if (e.thrusmoke === true || e.thrusmoke === 1) v.vsm++;
    }
    if (v) v._m[e.total_rounds_played ?? 0] = 1; // morreu nessa rodada
    const as = S.get(String(e.assister_steamid));
    if (as && e.assister_steamid !== e.user_steamid && e.assister_team_num !== e.user_team_num) { as.a++; if (e.assistedflash) as.fas++; }
  }
  // troca (trade): matar, em até 5 segundos, quem acabou de matar um colega seu
  const JANELA = 5 * 64; // 5 s a 64 ticks
  for (let i = 0; i < ordenadas.length; i++) {
    const e2 = ordenadas[i];
    const a = S.get(String(e2.attacker_steamid));
    if (!a || e2.attacker_steamid === e2.user_steamid || e2.attacker_team_num === e2.user_team_num) continue;
    for (let j = i - 1; j >= 0 && (e2.tick || 0) - (ordenadas[j].tick || 0) <= JANELA; j--) {
      const e1 = ordenadas[j];
      if ((e1.total_rounds_played ?? 0) !== (e2.total_rounds_played ?? 0)) break;
      if (String(e1.attacker_steamid) === String(e2.user_steamid) && e1.user_team_num === e2.attacker_team_num && e1.user_steamid !== e2.attacker_steamid) { a.tk++; break; }
    }
  }
  for (const e of danos) {
    const a = S.get(String(e.attacker_steamid));
    if (!a || e.attacker_steamid === e.user_steamid) continue;
    if (e.attacker_team_num === e.user_team_num) { a.ff++; if (String(e.weapon).includes('hegrenade')) a.he += e.dmg_health || 0; }
    else {
      a.dmg += e._ef ?? (e.dmg_health || 0);
      if (/hegrenade|inferno|molotov|incgrenade/.test(String(e.weapon))) a.ud += e._ef ?? (e.dmg_health || 0); // dano de granada nos inimigos
      if (/hegrenade/.test(String(e.weapon))) a.hed += e._ef ?? (e.dmg_health || 0); // pódio (21/11): dano só de HE nos inimigos
    }
  }
  // pódio (21/11): estrelas de MVP de cada rodada
  let mvpsLidos = false;
  try { const L = parseEvent(arquivo, 'round_mvp'); for (const e of L) { const a = S.get(String(e.user_steamid)); if (a) a.mv++; } mvpsLidos = L.length > 0; } catch { /* sem o evento */ }
  // 22/11: a demo do CS2 não traz o evento round_mvp; o placar guarda as estrelas no jogador (m_iMVPs, acumulado na partida).
  // Pegamos o maior valor de cada um nas fotos do fim de cada rodada, do começo da seguinte e do fim da partida.
  if (!mvpsLidos) try {
    const tk = [...new Set(parseEvent(arquivo, 'round_end').map((e) => e.tick).concat(parseEvent(arquivo, 'round_freeze_end').map((e) => e.tick)))];
    let linhas = [];
    try { linhas = parseTicks(arquivo, ['mvps'], tk.concat([-1])); } catch { linhas = parseTicks(arquivo, ['mvps'], tk); }
    const mx = new Map();
    for (const l of linhas) { const v = Number(l.mvps); if (Number.isFinite(v)) mx.set(String(l.steamid), Math.max(mx.get(String(l.steamid)) || 0, v)); }
    if ([...mx.values()].some((v) => v > 0)) { for (const [id, v] of mx) { const a = S.get(id); if (a) a.mv = v; } mvpsLidos = true; }
  } catch { /* sem as estrelas */ }
  for (const st of S.values()) st.v14 = mvpsLidos ? 1 : 0;
  for (const e of cegos) {
    const a = S.get(String(e.attacker_steamid));
    if (!a || e.attacker_steamid === e.user_steamid) continue;
    if (e.attacker_team_num === e.user_team_num) a.fa++;
    else if ((e.blind_duration || 0) >= 1.5) a.eb++; // inimigo realmente cegado (mais de 1,5 s)
  }
  // flashes lançadas
  try {
    for (const e of parseEvent(arquivo, 'flashbang_detonate')) { const a = S.get(String(e.user_steamid)); if (a) a.fl++; }
  } catch { /* sem o dado, o item fica de fora */ }
  try {
    for (const e of parseEvent(arquivo, 'smokegrenade_detonate')) { const a = S.get(String(e.user_steamid)); if (a) a.sm++; }
  } catch { /* sem o dado, o item fica de fora */ }
  // ---- coleta v3 ----
  const NAO_ARMA = /knife|bayonet|grenade|flashbang|molotov|incgrenade|inferno|decoy|smoke|c4|taser|world/i;
  const nomeArma = (w) => String(w || '').replace(/^weapon_/, '').toLowerCase();
  const ehArma = (w) => { const n = nomeArma(w); return !!n && !NAO_ARMA.test(n); };
  // mira: tiros disparados com arma de fogo e tiros que acertaram um inimigo
  try { for (const e of parseEvent(arquivo, 'weapon_fire')) { const s = S.get(String(e.user_steamid)); if (s && ehArma(e.weapon)) s.tf++; } }
  catch { /* sem os tiros: a mira usa só o headshot */ }
  const heInim = new Map(), heAmigo = new Map(), fogos = new Map();
  for (const e of danos) {
    const id = String(e.attacker_steamid), a = S.get(id);
    if (!a || e.attacker_steamid === e.user_steamid) continue;
    const w = nomeArma(e.weapon), dano = e.dmg_health || 0, amigo = e.attacker_team_num === e.user_team_num;
    if (amigo) {
      if (ehArma(w) && dano >= 15) a.ffx++; // fogo amigo: cada tiro que tirou 15 ou mais de vida de um colega
      // HE no time (15/11): cada colega que tomou 10 ou mais de dano da mesma HE conta 1 (dois colegas atingidos = 2)
      if (/hegrenade/.test(w)) { const kh = id + '|' + e.tick + '|' + e.user_steamid; heAmigo.set(kh, (heAmigo.get(kh) || 0) + dano); }
    } else {
      if (ehArma(w)) a.ta++;
      if (/hegrenade/.test(w)) heInim.set(id + '|' + e.tick, (heInim.get(id + '|' + e.tick) || 0) + dano);
      if (/inferno|molotov|incgrenade/.test(w)) (fogos.get(id) || fogos.set(id, []).get(id)).push({ t: e.tick || 0, d: dano });
    }
  }
  // cada HE explode num tick: soma o dano daquele tick
  for (const [k, d] of heInim) if (d >= 50) S.get(k.split('|')[0]).heb++;
  for (const [k, d] of heAmigo) if (d >= 10) S.get(k.split('|')[0]).hex++;
  // molotov queima por uns 7 s: danos do mesmo jogador dentro de 8 s contam como a mesma molotov
  for (const [id, L] of fogos) {
    L.sort((x, y) => x.t - y.t);
    let ini = null, soma = 0;
    const fecha = () => { if (ini != null && soma >= 30) S.get(id).mob++; };
    for (const x of L) { if (ini == null || x.t - ini > 8 * 64) { fecha(); ini = x.t; soma = 0; } soma += x.d; }
    fecha();
  }
  // cegador do time: cada flash (mesmo tick) que cegou um colega por 1,5 s ou mais conta 1
  const flAmigo = new Set();
  for (const e of cegos) {
    if (!S.has(String(e.attacker_steamid)) || e.attacker_steamid === e.user_steamid) continue;
    if (e.attacker_team_num === e.user_team_num && (e.blind_duration || 0) >= 1.5) flAmigo.add(String(e.attacker_steamid) + '|' + e.tick);
  }
  for (const k of flAmigo) S.get(k.split('|')[0]).fax++;
  // flash no colega (21/11): para cada colega cegado, o tempo, o ângulo da flash em relação à mira dele e se a mesma flash deu resultado.
  // Regra do Cegador do time (decisão do Juan, 21/11): conta a flash que deixou um colega 3 s ou mais cego, estourando de frente (até 45° da mira),
  // e que não virou assistência nem teve o colega matando no estouro. Uma flash conta 1, mesmo cegando vários colegas.
  try {
    const tf = cegos.filter((e) => e.attacker_steamid !== e.user_steamid && e.attacker_team_num === e.user_team_num && S.has(String(e.attacker_steamid)));
    let det = []; try { det = parseEvent(arquivo, 'flashbang_detonate'); } catch {}
    const porEnt = new Map(det.filter((d) => d.entityid != null).map((d) => [String(d.entityid), d]));
    const achar = (e) => (e.entityid != null && porEnt.get(String(e.entityid))) || det.filter((d) => String(d.user_steamid) === String(e.attacker_steamid) && d.tick <= e.tick && e.tick - d.tick <= 4).sort((a, b) => b.tick - a.tick)[0] || null;
    const ticks = [...new Set(tf.map((e) => Math.max(1, (e.tick || 1) - 1)))];
    const pos = new Map(), campos = {};
    const tentar = (lista) => { try { for (const l of parseTicks(arquivo, lista, ticks)) { const k = String(l.steamid) + '|' + l.tick; pos.set(k, { ...(pos.get(k) || {}), ...l }); for (const c of lista) if (l[c] != null) campos[c] = 1; } } catch {} };
    tentar(['X', 'Y', 'Z', 'pitch', 'yaw']);
    tentar(['flash_max_alpha', 'flash_duration']);
    tentar(['CCSPlayerPawn.m_flFlashMaxAlpha', 'CCSPlayerPawn.m_flFlashDuration']);
    const L = [];
    for (const e of tf) {
      const d = achar(e), p0 = pos.get(String(e.user_steamid) + '|' + Math.max(1, (e.tick || 1) - 1)) || {};
      // leitor reserva: a posição, a mira e o brilho vêm no próprio evento
      const p = typeof p0.X === 'number' ? p0 : { ...p0, X: e._px, Y: e._py, Z: e._pz, pitch: e._pitch, yaw: e._yaw, flash_max_alpha: p0.flash_max_alpha ?? e._al };
      if (e._al != null) campos.flash_max_alpha = 1; if (typeof e._yaw === 'number') campos.yaw = 1;
      let ang = null, dist = null;
      if (d && typeof p.X === 'number' && typeof p.yaw === 'number') {
        const ox = p.X, oy = p.Y, oz = (p.Z || 0) + 64, vx = d.x - ox, vy = d.y - oy, vz = d.z - oz, n = Math.hypot(vx, vy, vz) || 1;
        const yw = p.yaw * Math.PI / 180, pt = (p.pitch || 0) * Math.PI / 180;
        const fx = Math.cos(pt) * Math.cos(yw), fy = Math.cos(pt) * Math.sin(yw), fz = -Math.sin(pt);
        ang = Math.round(Math.acos(Math.max(-1, Math.min(1, (fx * vx + fy * vy + fz * vz) / n))) * 180 / Math.PI);
        dist = Math.round(n * 0.0254); // unidades do jogo para metros
      }
      const al = p.flash_max_alpha ?? p['CCSPlayerPawn.m_flFlashMaxAlpha'] ?? null;
      // lado bom da mesma flash: virou assistência de flash (até 5 s depois) ou o colega cegado matou alguém perto do estouro (1 s antes até 1 s depois)
      const t0 = d ? d.tick : e.tick, thr = String(e.attacker_steamid), vit = String(e.user_steamid);
      const boa = mortes.some((m) => m.tick >= t0 && m.tick <= t0 + 5 * 64 && m.assistedflash && String(m.assister_steamid) === thr && m.attacker_team_num !== m.user_team_num) ? 'virou assistência'
        : mortes.some((m) => String(m.attacker_steamid) === vit && m.attacker_team_num !== m.user_team_num && m.tick >= t0 - 64 && m.tick <= t0 + 64) ? 'colega matou no estouro' : null;
      L.push({ t: Math.round((e.blind_duration || 0) * 10) / 10, ang, dist, al: al == null ? null : Math.round(al), boa });
      e._fl = { ang, boa, chave: String(e.attacker_steamid) + '|' + (d ? (d.entityid ?? d.tick) : e.tick) };
    }
    Object.defineProperty(S, '_fl', { value: { L, campos: Object.keys(campos), achadas: L.filter((x) => x.ang != null).length, det: det.length, detXY: det.filter((d) => typeof d.x === 'number').length, comPos: tf.filter((e) => typeof e._px === 'number' || typeof e._yaw === 'number').length }, enumerable: false, configurable: true });
  } catch (err) { Object.defineProperty(S, '_fl', { value: { erro: String((err && err.message) || err).slice(0, 120) }, enumerable: false, configurable: true }); }
  {
    const fl = S._fl, ruim = new Set(), boa = new Set();
    const comAng = fl && fl.L ? fl.achadas : 0, total = fl && fl.L ? fl.L.length : 0;
    for (const e of cegos) {
      const x = e._fl; if (!x || !S.has(String(e.attacker_steamid))) continue;
      if (x.boa) boa.add(x.chave);
      else if ((e.blind_duration || 0) >= 3 && x.ang != null && x.ang <= 45) ruim.add(x.chave);
    }
    for (const k of boa) ruim.delete(k); // a flash que deu resultado com um colega não conta como ruim
    // só vale quando o ângulo foi lido (ou ninguém do time foi cegado); senão a partida fica fora do Cegador do time
    const ok = total === 0 || comAng === total;
    for (const st of S.values()) { st.v13 = ok ? 1 : 0; st.fx2 = 0; st.fab = 0; }
    if (ok) { for (const k of ruim) S.get(k.split('|')[0]).fx2++; for (const k of boa) S.get(k.split('|')[0]).fab++; }
  }
  // ---- coleta v4: mira ----
  try { miraV4(arquivo, S, danos, ehArma, nomeArma); } catch { for (const x of S.values()) { x.v4 = 0; x.v5 = 0; x.vc = 3; } /* sem esses números, a mira usa o que tiver */ }
  // comprou à toa: morreu com 3 granadas ou mais na mão
  try {
    const comInv = mortes.filter((e) => S.has(String(e.user_steamid)));
    let inv = null;
    if (comInv.length && comInv.every((e) => e.granadas == null)) {
      // leitor principal: inventário um tick antes da morte
      const L = parseTicks(arquivo, ['inventory'], [...new Set(comInv.map((e) => (e.tick || 1) - 1))]);
      inv = new Map(L.map((l) => [String(l.steamid) + '|' + l.tick, (Array.isArray(l.inventory) ? l.inventory : []).filter((n) => /grenade|flashbang|molotov|incendiary|decoy/i.test(String(n))).length]));
    }
    const hist = [0, 0, 0, 0];
    Object.defineProperty(S, '_hist', { value: hist, enumerable: false });
    for (const e of comInv) {
      const s = S.get(String(e.user_steamid));
      const g = e.granadas != null ? e.granadas : inv ? inv.get(String(e.user_steamid) + '|' + ((e.tick || 1) - 1)) : null;
      if (g == null) continue;
      s.ugn++;
      hist[Math.min(g, 3)]++;
      if (g >= 3) s.uct++;
    }
  } catch { /* sem o inventário, o "comprou à toa" fica sem dado */ }
  // vitória: time de cada jogador no fim de cada rodada contra o vencedor da rodada
  try {
    const ticks = fins.map((f) => f.tick).filter(Boolean);
    const lin = parseTicks(arquivo, ['team_num'], ticks);
    const venc = new Map(fins.map((f) => [f.tick, f.winner]));
    const cont = new Map(ids.map((id) => [id, { ganhas: 0, tot: 0 }]));
    for (const l of lin) {
      const c = cont.get(String(l.steamid)); if (!c) continue;
      const w = venc.get(l.tick);
      const eq = (w === 'T' || w === 2 ? 2 : w === 'CT' || w === 3 ? 3 : null);
      if (eq == null) continue;
      c.tot++; if (l.team_num === eq) c.ganhas++;
    }
    for (const [id, c] of cont) if (c.tot) S.get(id).w = c.ganhas > c.tot - c.ganhas ? 1 : c.ganhas === c.tot - c.ganhas ? null : 0;
  } catch { /* sem o dado, a vitória fica de fora */ }
  // coleta v9 (19/11): rating Premier da própria demo (antes da partida e o previsto para vitória/derrota/empate).
  // Assim cada partida tem quanto o jogador ganhou ou perdeu, sem depender da leitura do perfil uma vez por dia.
  try {
    const t0 = fins.map((f) => f.tick || 0).filter(Boolean).sort((a, b) => a - b)[0];
    const rkd = { linhas: 0, comCampo: 0, positivo: 0, tipos: {} }; // diagnóstico só com contagens
    Object.defineProperty(S, '_rk', { value: rkd, enumerable: false, configurable: true });
    if (t0) for (const l of parseTicks(arquivo, ['rank', 'rank_if_win', 'rank_if_loss', 'rank_if_tie', 'comp_rank_type'], [t0])) {
      rkd.linhas++; if (l.rank != null) rkd.comCampo++; if (Number(l.rank) > 0) rkd.positivo++;
      const tp = l.comp_rank_type == null ? '?' : String(l.comp_rank_type); rkd.tipos[tp] = (rkd.tipos[tp] || 0) + 1;
      const s = S.get(String(l.steamid || ''));
      const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);
      if (!s || l.comp_rank_type != null && Number(l.comp_rank_type) !== 11) continue; // 11 = Premier
      if (n(l.rank) && n(l.rank) >= 1000) { s.rk0 = n(l.rank); s.rkw = n(l.rank_if_win); s.rkl = n(l.rank_if_loss); s.rke = n(l.rank_if_tie); }
    }
  } catch { /* sem o rating na demo, a partida usa a leitura do dia */ }
  let mapa = null;
  try { const h = parseHeader(arquivo); mapa = String(h.map_name || h.mapName || h.map || '').replace(/^.*\//, '') || null; } catch { /* sem o mapa, a partida fica sem nome de mapa */ }
  const peso = [0, 1, 4, 9, 16, 25];
  const saida = {};
  Object.defineProperty(saida, '_ev', { value: { mortes, danos, fins }, enumerable: false });
  Object.defineProperty(saida, '_hist', { value: S._hist || null, enumerable: false });
  Object.defineProperty(saida, '_cs', { value: S._cs || null, enumerable: false });
  Object.defineProperty(saida, '_rk', { value: S._rk || null, enumerable: false });
  Object.defineProperty(saida, '_fl', { value: S._fl || null, enumerable: false });
  for (const [id, s] of S) {
    if (!s.k && !s.d && !s.dmg) continue; // não estava nessa partida
    for (const k of Object.values(s._r)) { const n = Math.min(k, 5); s['m' + n]++; }
    for (const [rd, k] of Object.entries(s._r)) if (k >= 2 && !s._m[rd]) s.ks2++; // 2+ abates e saiu vivo do round
    delete s._r; delete s._m; delete s._n; delete s._u;
    s.dmg = Math.round(s.dmg); s.he = Math.round(s.he); s.ud = Math.round(s.ud); s.mapa = mapa;
    saida[id] = s;
  }
  return saida;
}

// ---- coleta v4: estatísticas de mira no modelo do Leetify ----
// Velocidade máxima de cada arma (unidades por segundo). O tiro só é preciso com o boneco a 34% dela ou menos.
const VEL_MAX = { ak47: 215, m4a1: 225, m4a1_silencer: 225, famas: 220, galilar: 215, aug: 220, sg556: 210, awp: 200, ssg08: 230,
  deagle: 230, revolver: 220, glock: 240, usp_silencer: 240, hkp2000: 240, p250: 240, fiveseven: 240, tec9: 240, cz75a: 240, elite: 240,
  mp9: 240, mac10: 240, mp7: 220, mp5sd: 235, ump45: 230, p90: 230, bizon: 240, negev: 150, m249: 195,
  nova: 220, xm1014: 215, mag7: 225, sawedoff: 210, g3sg1: 215, scar20: 215 };
const RIFLE = /^(ak47|m4a1|m4a1_silencer|famas|galilar|aug|sg556)$/;
const ESCOPETA = /^(nova|xm1014|mag7|sawedoff)$/;
// contra-strafe só com as armas que erram muito andando: rifles, AWP/Scout/automáticas de sniper e Desert Eagle.
// Com submetralhadora e pistola leve, atirar andando de perto é jogada válida (conferência de 14/11: 1 em 4 tiros era assim).
const CONTRA = RIFLE; // como no Leetify: só tiros de rifle (14/11: tirados AWP e snipers)
function miraV4(arquivo, S, danos, ehArma, nomeArma) {
  // coleta v5 (14/11, noite): as definições do Leetify, o mais perto que dá sem ler quem estava vendo quem.
  // acertos em inimigos com arma de fogo, por jogador e tick (cada tiro acerta no mesmo tick em que sai)
  const acertos = new Map();
  for (const e of danos) {
    const id = String(e.attacker_steamid), s = S.get(id);
    if (!s || e.attacker_steamid === e.user_steamid || e.attacker_team_num === e.user_team_num || !ehArma(e.weapon)) continue;
    (acertos.get(id) || acertos.set(id, new Set()).get(id)).add(e.tick || 0);
    const arma = nomeArma(e.weapon);
    if (ESCOPETA.test(arma) || arma === 'awp') continue; // escopeta (cada bago é um acerto) e AWP ficam fora da conta da cabeça, como no Leetify
    // precisão na cabeça: acertos na cabeça / acertos (no CS2 o pescoço conta como cabeça: hitgroup 1 ou 8)
    s.hta++;
    const hg = e.hitgroup;
    if (hg === 1 || hg === 8 || /head|neck/i.test(String(hg ?? ''))) s.hc++;
  }
  const tiros = new Map();
  for (const e of parseEvent(arquivo, 'weapon_fire')) {
    const id = String(e.user_steamid);
    if (!S.has(id) || !ehArma(e.weapon)) continue;
    (tiros.get(id) || tiros.set(id, []).get(id)).push({ t: e.tick || 0, w: nomeArma(e.weapon), v0: e._v0 });
  }
  const acertou = (id, t) => { const A = acertos.get(id); return !!A && (A.has(t) || A.has(t + 1)); };
  // "em combate": algum tiro dele acertou um inimigo até 1 s antes ou depois. É o substituto do "inimigo visto" do
  // Leetify: deixa de fora tiro em smoke, spam e prefire.
  const lista = new Map([...acertos].map(([id, A]) => [id, [...A].sort((a, b) => a - b)]));
  const emCombate = (id, t) => { const L = lista.get(id); if (!L) return false; for (const h of L) { if (h >= t - 64 && h <= t + 64) return true; if (h > t + 64) break; } return false; };
  const parar = []; // tiros de rifle e sniper em combate: contra-strafe (como no Leetify, "rifles e AWP")
  for (const [id, L] of tiros) {
    L.sort((a, b) => a.t - b.t);
    const s = S.get(id);
    // spray: 3 tiros ou mais de rifle em sequência (até 12 ticks entre um e outro, com a mesma arma)
    let seq = [];
    const fecha = () => {
      if (seq.length >= 3) {
        const n = seq.filter((x) => acertou(id, x.t)).length;
        if (n) { s.sp += seq.length; s.sa += n; } // spray que não acertou ninguém (smoke, spam) fica de fora
      }
      seq = [];
    };
    for (const x of L) {
      if (RIFLE.test(x.w)) { if (seq.length && (x.t - seq[seq.length - 1].t > 12 || x.w !== seq[seq.length - 1].w)) fecha(); seq.push(x); }
      else fecha();
      if (ESCOPETA.test(x.w) || !emCombate(id, x.t)) continue;
      // precisão em combate: dos tiros dados em combate, quantos acertaram
      s.ea++; if (acertou(id, x.t)) s.eh++;
      if (CONTRA.test(x.w)) parar.push({ id, ...x });
    }
    fecha();
  }
  // contra-strafe: dos tiros de rifle e sniper em combate, quantos saíram com o boneco lento o bastante para ser preciso
  let vel0 = (x) => x.v0;
  if (parar.length && parar.every((x) => x.v0 == null)) {
    // leitor principal: posição do boneco no tick do tiro e no anterior
    const ticks = new Set();
    for (const x of parar) for (const d of [0, 1]) if (x.t - d > 0) ticks.add(x.t - d);
    const pos = new Map();
    try { for (const l of parseTicks(arquivo, ['X', 'Y'], [...ticks])) if (typeof l.X === 'number') pos.set(String(l.steamid) + '|' + l.tick, l); }
    catch { /* sem a posição, o contra-strafe fica sem dado */ }
    vel0 = (x) => { const a = pos.get(x.id + '|' + x.t), b = pos.get(x.id + '|' + (x.t - 1)); return a && b ? Math.hypot(a.X - b.X, a.Y - b.Y) * 64 : null; };
  }
  const hcs = [0, 0, 0, 0]; // conferência: velocidade no tiro (parado, quase parando, freando, correndo)
  for (const x of parar) {
    const v0 = vel0(x);
    if (v0 == null || v0 > 400) continue; // sem posição ou teleporte: fica de fora
    const mx = VEL_MAX[x.w] || 230, lim = 0.34 * mx;
    const s = S.get(x.id); s.csn++; if (v0 <= lim) s.csb++;
    hcs[v0 <= lim ? 0 : v0 <= 1.5 * lim ? 1 : v0 <= 0.7 * mx ? 2 : 3]++;
  }
  Object.defineProperty(S, '_cs', { value: hcs, enumerable: false, configurable: true });
}

// 4b) quadro completo da partida: os 10 jogadores (inclusive quem não está no painel), placar e KAST.
// "eq" é 0 ou 1: quem estava do lado T no começo da partida é o time 0, o outro é o time 1 (vale a partida toda, mesmo com a troca de lado).
function completa(arquivo, ev) {
  const { mortes, danos, fins } = ev;
  const ordem = [...fins].filter((f) => f.tick).sort((a, b) => a.tick - b.tick);
  const rounds = ordem.length;
  if (!rounds) throw new Error('demo sem rodadas');
  const idx = new Map(ordem.map((f, i) => [f.tick, i]));
  const lado = (w) => (w === 'T' || w === 2 ? 2 : w === 'CT' || w === 3 ? 3 : null);
  const lin = parseTicks(arquivo, ['name', 'team_num'], ordem.map((f) => f.tick));
  const porTick = new Map();
  const J = new Map();
  for (const l of lin) {
    const id = String(l.steamid || '');
    if (!/^\d{17}$/.test(id) || (l.team_num !== 2 && l.team_num !== 3)) continue;
    (porTick.get(l.tick) || porTick.set(l.tick, []).get(l.tick)).push({ id, lado: l.team_num });
    let j = J.get(id);
    if (!j) { j = { id, nome: '', eq: null, k: 0, d: 0, a: 0, dmg: 0, hs: 0, m2: 0, m3: 0, m4: 0, m5: 0, _ka: new Set(), _mortos: new Set(), _r: {}, _pres: new Set() }; J.set(id, j); }
    if (l.name) j.nome = String(l.name).slice(0, 40);
    j._pres.add(idx.get(l.tick));
  }
  // times: no primeiro registro, T = time 0 e CT = time 1; quem chega depois entra no time dos que estão do mesmo lado que ele
  for (const f of ordem) {
    const linhas = porTick.get(f.tick) || [];
    for (const x of linhas) { const j = J.get(x.id); if (j.eq == null && f === ordem[0]) j.eq = x.lado === 2 ? 0 : 1; }
    const ladoDoTime0 = (linhas.find((x) => J.get(x.id).eq === 0) || {}).lado
      ?? ((linhas.find((x) => J.get(x.id).eq === 1) || {}).lado === 2 ? 3 : (linhas.find((x) => J.get(x.id).eq === 1) || {}).lado === 3 ? 2 : null);
    f._l0 = ladoDoTime0;
    for (const x of linhas) { const j = J.get(x.id); if (j.eq == null && ladoDoTime0 != null) j.eq = x.lado === ladoDoTime0 ? 0 : 1; }
  }
  const placar = [0, 0];
  for (const f of ordem) {
    const w = lado(f.winner); if (w == null || f._l0 == null) continue;
    placar[w === f._l0 ? 0 : 1]++;
  }
  const ordenadas = [...mortes].filter((e) => (e.total_rounds_played ?? 0) < rounds).sort((a, b) => (a.tick || 0) - (b.tick || 0));
  const JANELA = 5 * 64;
  for (let i = 0; i < ordenadas.length; i++) {
    const e = ordenadas[i], rd = e.total_rounds_played ?? 0;
    const v = J.get(String(e.user_steamid)), a = J.get(String(e.attacker_steamid)), as = J.get(String(e.assister_steamid));
    const inimigo = e.attacker_team_num !== e.user_team_num;
    const suicidio = String(e.attacker_steamid) === String(e.user_steamid);
    if (v) { v.d++; v._mortos.add(rd); }
    if (a && !suicidio && inimigo) { a.k++; if (e.headshot) a.hs++; a._ka.add(rd); a._r[rd] = (a._r[rd] || 0) + 1; }
    if (as && String(e.assister_steamid) !== String(e.user_steamid) && e.assister_team_num !== e.user_team_num) { as.a++; as._ka.add(rd); }
    if (v && inimigo && !suicidio) { // trocado: um colega do morto mata o assassino em até 5 s
      for (let k = i + 1; k < ordenadas.length && (ordenadas[k].tick || 0) - (e.tick || 0) <= JANELA; k++) {
        const e2 = ordenadas[k];
        if ((e2.total_rounds_played ?? 0) !== rd) break;
        if (String(e2.user_steamid) === String(e.attacker_steamid) && e2.attacker_team_num === e.user_team_num && String(e2.attacker_steamid) !== String(e2.user_steamid)) { v._ka.add(rd); break; }
      }
    }
  }
  for (const e of danos) {
    const a = J.get(String(e.attacker_steamid));
    if (!a || String(e.attacker_steamid) === String(e.user_steamid) || e.attacker_team_num === e.user_team_num) continue;
    a.dmg += e._ef ?? (e.dmg_health || 0);
  }
  const jog = [];
  for (const j of J.values()) {
    if (j.eq == null || (!j.k && !j.d && !j.dmg && !j.a)) continue;
    for (const k of Object.values(j._r)) j['m' + Math.min(k, 5)]++;
    let ka = 0; for (const r of j._pres) if (j._ka.has(r) || !j._mortos.has(r)) ka++; // K, A, sobreviveu ou foi trocado
    jog.push({ id: j.id, nome: j.nome || 'Jogador', eq: j.eq, r: j._pres.size, k: j.k, d: j.d, a: j.a, dmg: Math.round(j.dmg), hs: j.hs, ka, m2: j.m2, m3: j.m3, m4: j.m4, m5: j.m5 });
  }
  if (jog.length < 2) throw new Error('quadro vazio');
  let mapa = null;
  try { const h = parseHeader(arquivo); mapa = String(h.map_name || h.mapName || h.map || '').replace(/^.*\//, '') || null; } catch { /* sem mapa */ }
  return { mapa, rounds, placar, jog };
}

const CONFERIR = process.env.CONFERIR === 'sim';

mkdirSync('saida', { recursive: true });
const partidas = [];
const completas = [];
const codigos = [];
const analises = [];
const lugares = []; // 22/12: lugar das mortes e do plant, e compra de cada um (vai em pedido separado)
const ruins = new Map(); // matchId -> 'indisponivel' | 'falha'
let n = 0;
for (const pt of porPartida.values()) {
  n++;
  if ((Date.now() - inicio) / 60000 > LIMITE_MIN) { log('Tempo acabando: o resto fica para a próxima execução.'); break; }
  try {
    const { url, horario, rkGC } = await urlDaDemo(pt.codigo, pt.id);
    pt.horario = horario;
    const bz = `saida/p${n}.dem.bz2`;
    // só baixa de endereços da Valve/Steam (o link vem de fora; não confiamos às cegas)
    const hostOk = (u) => /^https?:\/\/[a-z0-9.-]+\.(valve\.net|steamcontent\.com|steamserver\.net|steamcdn-a\.akamaihd\.net)\//i.test(u);
    if (!hostOk(url)) throw new Error('DEMO_ENDERECO_ESTRANHO');
    const r = await fetch(url);
    // se o servidor redirecionar, o destino final também tem que ser da Valve
    if (r.url && !hostOk(r.url)) throw new Error('DEMO_ENDERECO_ESTRANHO');
    if (r.status === 404 || r.status === 403) throw new Error('DEMO_INDISPONIVEL');
    if (!r.ok) throw new Error(`download ${r.status}`);
    if (Number(r.headers.get('content-length') || 0) > 600e6) throw new Error('DEMO_GRANDE_DEMAIS');
    writeFileSync(bz, Buffer.from(await r.arrayBuffer()));
    if (/\.bz2$/i.test(url)) execFileSync('bunzip2', ['-f', bz]);
    const arq = bz.replace(/\.bz2$/, '');
    // lê os números de todas as pessoas do painel que jogaram essa partida
    const todos = fontes.map((f) => f.steam64);
    let s;
    usar(dpLib);
    try { s = estatisticas(arq, todos); }
    catch (e0) {
      // o demoparser2 não abriu: tenta o leitor reserva antes de desistir
      try {
        usar(await lerComCs2(arq));
        s = estatisticas(arq, todos);
        log(`  (partida ${n}: lida pelo leitor reserva cs2parser)`);
      } catch (e1) {
        log(`  (leitor reserva também falhou: ${String((e1 && e1.message) || e1).replace(/\d{9,}/g, '#').slice(0, 80)})`);
        usar(dpLib);
        const e = e0;
      // diagnóstico da demo que o leitor não conseguiu abrir: só números de versão e tamanho (nada de nomes de servidor ou jogadores)
      try {
        const h = parseHeader(arq) || {};
        const v = Object.entries(h).filter(([k, x]) => /protocol|build|patch|version/i.test(k) && !/guid|name/i.test(k) && (typeof x === 'number' || (typeof x === 'string' && x.length <= 20))).map(([k, x]) => `${k}=${x}`).join(' ');
        log(`  (demo que falhou: ${v || 'sem campos de versão'}; ${Math.round(statSync(arq).size / 1e6)} MB)`);
      } catch { /* sem o cabeçalho, segue */ }
      throw e;
      }
    }
    // modo da partida (21/12, decisão do Juan): Premier (p), competitivo (c) ou Wingman (w), anotado em cada registro.
    // Só anota: nada muda no que conta hoje. Sem certeza, a partida fica sem modo e conta como sempre contou.
    let modo = null;
    try { modo = modoDaPartida(s._rk && s._rk.tipos, rkGC, s._rk && s._rk.linhas); } catch { modo = null; }
    if (modo) for (const x of Object.values(s)) if (x && typeof x === 'object') x.md = modo;
    try { // só o modo e contagens de tipo de ranking (nada pessoal)
      const tp = s._rk && s._rk.tipos ? Object.entries(s._rk.tipos).map(([k, v]) => k + '=' + v).join(' ') : '-';
      log(`  Modo da partida: ${modo ? NOME_MODO[modo] : 'não identificado (conta como antes)'} | tipos de ranking na demo: ${tp || '-'}`);
    } catch { /* o log não pode derrubar a leitura */ }
    // rating da partida: se a demo não trouxe, usa o que a Valve informou junto com a partida (rank_id antes; previsto para vitória/derrota/empate)
    const rkInfo = { gc: rkGC ? rkGC.size : 0, gcPremier: 0, gcPrevisto: 0, gcMudanca: 0 };
    for (const [id, x] of Object.entries(s)) {
      const g = rkGC && rkGC.get(Number(BigInt(id) - 76561197960265728n));
      if (!g || Number(g.rank_type_id) !== 11) continue;
      rkInfo.gcPremier++;
      const n2 = (v) => (Number(v) > 0 ? Math.round(Number(v)) : null);
      if (n2(g.rank_if_win) || n2(g.rank_if_lose)) rkInfo.gcPrevisto++;
      if (g.rank_change != null && Number(g.rank_change) !== 0) rkInfo.gcMudanca++;
      if (!x.rk0 && n2(g.rank_id) >= 1000) {
        x.rk0 = n2(g.rank_id); x.rkw = n2(g.rank_if_win); x.rkl = n2(g.rank_if_lose); x.rke = n2(g.rank_if_tie);
        if (!x.rkw && !x.rkl && Number.isFinite(Number(g.rank_change)) && Number(g.rank_change) !== 0) { // só a mudança: vale para o resultado que aconteceu
          const dep = x.rk0 + Math.round(Number(g.rank_change));
          if (x.w === 1) x.rkw = dep; else if (x.w === 0) x.rkl = dep; else x.rke = dep;
        }
      }
    }
    // quadro dos 10 jogadores (placar, KAST, quem não está no painel). Se falhar, a partida segue só com os números do painel.
    try {
      const q = completa(arq, s._ev);
      completas.push({ partida: pt.id, t: pt.horario, ...q });
      // coleta v12 (19/11): KAST de cada um do painel no próprio registro, para o Rating 2.0 da partida e do perfil
      for (const [id, st] of Object.entries(s)) { const j = q.jog.find((x) => x.id === id); if (j) { st.ka = j.ka; st.v12 = 1; } }
      if (CONFERIR) { // só totais por time: nada de nomes nem ids no log público
        const tot = [0, 1].map((eq) => q.jog.filter((x) => x.eq === eq).reduce((a, x) => ({ j: a.j + 1, k: a.k + x.k, d: a.d + x.d }), { j: 0, k: 0, d: 0 }));
        const d = new Date((pt.horario || 0) - 3 * 3600e3);
        log(`  Conferência: ${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}h, ${q.mapa || 'mapa ?'}, ${q.rounds} rodadas, placar ${q.placar[0]} x ${q.placar[1]} | time 1: ${tot[0].j} jogadores, ${tot[0].k} abates, ${tot[0].d} mortes | time 2: ${tot[1].j} jogadores, ${tot[1].k} abates, ${tot[1].d} mortes | do painel: ${Object.values(s).map((x) => x.k + '/' + x.d).join(', ') || 'ninguém'}`);
        // coleta nova (v3): só somas de quem é do painel, para conferir se os dados chegaram
        const v = Object.values(s).reduce((t, x) => { for (const c of ['tf', 'ta', 'heb', 'mob', 'ks2', 'ffx', 'fax', 'hex', 'uct', 'ugn', 'd']) t[c] = (t[c] || 0) + (x[c] || 0); return t; }, {});
        log(`  Coleta nova: tiros ${v.tf || 0}, acertos ${v.ta || 0}, HE boas ${v.heb || 0}, molotov boas ${v.mob || 0}, rounds de 2+ abates vivo ${v.ks2 || 0}, fogo amigo ${v.ffx || 0}, flash em amigo ${v.fax || 0}, HE em amigo ${v.hex || 0}, morreu com 3+ granadas ${v.uct || 0} (inventário lido em ${v.ugn || 0} de ${v.d || 0} mortes)`);
        log(`  Pódio (painel): estrelas ${Object.values(s).reduce((t, x) => t + ((x && x.mv) || 0), 0)}${Object.values(s).some((x) => x && x.v14) ? '' : ' (sem o evento de MVP)'}, dano de HE ${Object.values(s).reduce((t, x) => t + Math.round((x && x.hed) || 0), 0)}, assistências de flash ${Object.values(s).reduce((t, x) => t + ((x && x.fas) || 0), 0)}, abates de AWP ${Object.values(s).reduce((t, x) => t + ((x && x.awp) || 0), 0)}`);
        const m4 = Object.values(s).reduce((t, x) => { for (const c of ['hta', 'hc', 'ea', 'eh', 'sp', 'sa', 'csn', 'csb']) t[c] = (t[c] || 0) + (x[c] || 0); return t; }, {});
        log(`  Mira nova (painel): na cabeça ${m4.hc || 0} de ${m4.hta || 0} acertos, tiros em combate ${m4.ea || 0} (acertaram ${m4.eh || 0}), tiros em spray ${m4.sp || 0} (acertaram ${m4.sa || 0}), tiros de rifle em combate ${m4.csn || 0} (saíram parado ${m4.csb || 0})` + (s._cs ? ` | velocidade no tiro: parado ${s._cs[0]}, quase parando ${s._cs[1]}, freando ${s._cs[2]}, correndo ${s._cs[3]}` : ''));
        const v8 = Object.values(s).reduce((t, x) => ({ vrd: t.vrd + (x.vrd || 0), vsm: t.vsm + (x.vsm || 0), d: t.d + (x.d || 0) }), { vrd: 0, vsm: 0, d: 0 });
        log(`  Mortes (painel): ${v8.d} no total, ${v8.vrd} varado, ${v8.vsm} pela smoke`);
        { const fl = s._fl; // teste da flash: só números, sem nomes
          if (!fl) log('  Teste da flash: sem dados');
          else if (fl.erro) log(`  Teste da flash: erro (${fl.erro})`);
          else {
            const lado = (a) => (a == null ? '?' : a <= 45 ? 'frente' : a <= 90 ? 'lado' : a <= 135 ? 'lado de trás' : 'costas');
            log(`  Teste da flash${libAtual && libAtual.diag && libAtual.diag.flChaves ? ' (campos do boneco: ' + libAtual.diag.flChaves + ')' : ''}: ${fl.L.length} colegas cegados por flash do painel; ângulo lido em ${fl.achadas} (flashes estouradas ${fl.det}, com posição ${fl.detXY}; cegados com posição/mira ${fl.comPos})`);
            log(`    Regra antiga (1,5 s): ${fl.L.filter((x) => x.t >= 1.5).length} cegueiras | Regra nova (3 s, de frente, sem resultado bom): ${fl.L.filter((x) => x.t >= 3 && x.ang != null && x.ang <= 45 && !x.boa).length} cegueiras; no Cegador do time: ${Object.values(s).reduce((t, x) => t + ((x && x.fx2) || 0), 0)} flashes`);
            fl.L.slice().sort((a, b) => b.t - a.t).slice(0, 15).forEach((x, i) => log(`    #${i + 1}: ${String(x.t).replace('.', ',')} s, ${x.ang == null ? 'ângulo ?' : x.ang + '° (' + lado(x.ang) + ')'}, ${x.dist == null ? '' : x.dist + ' m, '}${x.boa ? ' - ' + x.boa : ''}`));
          } }
        const rkv = Object.values(s).filter((x) => x && typeof x === 'object');
        log(`  Rating na demo (painel): ${rkv.filter((x) => x.rk0).length} de ${rkv.length} jogadores com rating, ${rkv.filter((x) => x.rk0 && (x.rkw || x.rkl)).length} com o ganho/perda previsto`);
        log(`  Rating pela Valve (só contagens): ${rkInfo.gc} jogadores na partida, ${rkInfo.gcPremier} do painel com Premier, ${rkInfo.gcPrevisto} com o previsto, ${rkInfo.gcMudanca} com a mudança`);
        { const r = s._rk, dg2 = libAtual && libAtual.diag;
          log(`  Rating na demo (todos): ${r ? `${r.linhas} linhas, ${r.comCampo} com o campo, ${r.positivo} acima de 0, tipos de ranking ${Object.entries(r.tipos).map(([k, v]) => k + '=' + v).join(' ') || '-'}` : 'sem leitura'}` + (dg2 && dg2.rkChaves ? ` | campos do controlador: ${dg2.rkChaves}` : '')); }
        const h = s._hist, dg = libAtual && libAtual.diag;
        log(`  Granadas na hora da morte (painel): 0 = ${h ? h[0] : '?'}, 1 = ${h ? h[1] : '?'}, 2 = ${h ? h[2] : '?'}, 3+ = ${h ? h[3] : '?'}` + (dg ? ` | leitor reserva (fonte: ${dg.fonte}): ${dg.fotos} fotos de inventário (${dg.fotosComGranada} com granada), granadas pegas ${dg.pegou}, lançadas ${dg.lancou}, mortes com 3+ pela foto ${dg.morte3Foto} e pela contagem ${dg.morte3Conta} (todos os 10 jogadores)` : ''));
      }
    } catch (e) { log(`  (quadro completo indisponível nesta partida: ${String((e && e.message) || e).slice(0, 60)})`); }
    // Ranko Analyst: resumo por round (só eventos; sem posição por tick). Se falhar, a partida segue só com as estatísticas.
    try {
      const an = calcular(lerEventos(libAtual, arq));
      if (an) analises.push({ partida: pt.id, t: pt.horario, a: compactar(an) });
      if (an) { // conferência da compra (16/12): só contagens, sem nomes
        const cs = an.rounds.flatMap((r) => [r.compra.A, r.compra.B]), k = (x) => cs.filter((c) => c === x).length;
        log(`  Compra por round: dinheiro no banco ${an.banco ? 'lido' : 'NÃO lido (regra antiga)'} | armado ${k('full')}, meia ${k('meia')}, forçado ${k('forcado')}, eco ${k('eco')}, herói ${k('heroi')}, parcial sem banco ${k('force')}`);
      }
    } catch (e) { log('  (análise de rounds indisponível nesta partida)'); }
    // lugares e compra (22/12): leitura à parte. Se falhar, a partida segue normal e a releitura tenta de novo depois.
    try {
      const L = await comTempo(lerLugares(arq), 120000, 'demorou demais');
      lugares.push({ partida: pt.id, t: pt.horario, ...empacotar(L) });
      log(`  Lugares: ${resumoLugares(L)}`);
    } catch (e) { log(`  (lugares indisponíveis nesta partida: ${String((e && e.message) || e).slice(0, 60)})`); }
    usar(dpLib);
    rmSync(arq, { force: true });
    pt.stats = s;
    for (const [id, st] of Object.entries(s)) partidas.push({ steam64: id, partida: pt.id, t: pt.horario, s: st });
    codigos.push({ partida: pt.id, t: pt.horario, codigo: pt.codigo }); // guardado só no servidor, para reler a partida se precisar
    { // só contagens (sem nomes nem valores): mostra se o rating por partida veio da demo
      const rkv = Object.values(s).filter((x) => x && typeof x === 'object');
      log(`✔ partida ${n}/${porPartida.size} lida (${rkv.length} pessoas do painel, ${rkv.filter((x) => x.rk0 && (x.rkw || x.rkl)).length} com rating da partida)`);
    }
  } catch (e) {
    ruins.set(pt.id, e.message === 'DEMO_INDISPONIVEL' ? 'indisponivel' : 'falha');
    // o motivo vai para o log sem endereços nem números longos (códigos e ids), que o log é público
    const motivo = String((e && e.message) || e).replace(/https?:\/\/\S+/g, '[endereço]').replace(/\d{9,}/g, '#').replace(/\s+/g, ' ').slice(0, 110);
    log(`✖ partida ${n}/${porPartida.size}: ${e.message === 'DEMO_INDISPONIVEL' ? 'demo indisponível (expirou)' : 'falhou (' + motivo + '), tentamos de novo na próxima'}`);
  }
}

// 5) cada pessoa avança na fila até a primeira partida que falhou por motivo temporário
for (const p of pessoas) {
  let ultimo = null;
  for (const codigo of p.fila) {
    const id = String(decodeMatchShareCode(codigo).matchId);
    const lida = [...porPartida.values()].find((x) => x.id === id);
    const ruim = ruins.get(id);
    if (ruim === 'falha' || (!ruim && !lida?.stats)) break;
    ultimo = codigo;
  }
  const a = avancos.get(p.f.steam64); a.ultimo_codigo = ultimo;
}
if (CONFERIR) { log('Conferência concluída. Nada foi gravado e a fila não andou.'); steam.logOff(); await espera(500); process.exit(0); }
await worker('/interno/partidas', { method: 'POST', body: JSON.stringify({ partidas, completas, analises, ratings, codigos, avancos: [...avancos.values()] }) });
log(`Enviado: ${partidas.length} registros de partida e ${completas.length} quadro(s) completo(s).`);

// 6) lugares: envia os de hoje e relê, aos poucos, partidas já lidas que ainda têm demo na Valve.
// Vem DEPOIS de tudo: não toca em estatísticas, pontos nem na fila, e um erro aqui não derruba a execução.
const RELER_MIN = Number(process.env.RELER_MINUTOS || 3);
try {
  if (lugares.length) await worker('/interno/lugares', { method: 'POST', body: JSON.stringify({ lugares }) });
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
      writeFileSync(bz ? arq + '.bz2' : arq, Buffer.from(await r.arrayBuffer()));
      if (bz) execFileSync('bunzip2', ['-f', arq + '.bz2']);
      const L = await comTempo(lerLugares(arq), 120000, 'demorou demais');
      envio.lugares.push({ partida: String(x.partida), t: x.t, ...empacotar(L) });
      log(`  Releitura: ${resumoLugares(L)}`);
      ok++;
    } catch (e) {
      const m = String((e && e.message) || e);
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
process.exit(0);
