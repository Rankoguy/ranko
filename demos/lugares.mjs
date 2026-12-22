// Ranko Analyst (22/12): o LUGAR dos acontecimentos de uma partida e a compra de cada jogador.
// Só acontecimentos: onde cada um estava em cada morte, no plant e no defuse, e a região em que ficou no começo do round.
// O trajeto NÃO sai daqui: as posições intermediárias são usadas na conta e descartadas.
// O ponto é aproximado (quadrados de 32 unidades do mapa, uns 60 cm) e sem apelidos.
import { gzipSync } from 'node:zlib';

const Q = 32;                    // tamanho do quadrado
const DE = 10, ATE = 40;         // segundos do round em que olhamos onde a pessoa ficou
const PAWN = 'CCSPlayerPawn.';
const ler = (e, k) => (e ? (e instanceof Map ? e.get(PAWN + k) ?? e.get(k) : e[PAWN + k] ?? e[k]) : undefined);

export async function lerLugares(arquivo) {
  const { DemoReader, EntityMode } = await import('cs2parser'); // carregada só aqui: se falhar, o resto do robô segue
  const rd = new DemoReader();
  const ids = [], nomes = [];    // jogadores e nomes de lugar do próprio jogo, na ordem em que aparecem
  let rounds = [], at = null, ultimo = null;
  const iJ = (p) => { const s = String((p && p.steamId) || ''); if (!/^\d{17}$/.test(s)) return -1; let i = ids.indexOf(s); if (i < 0) i = ids.push(s) - 1; return i; };
  const iN = (n) => { const s = String(n || '?').slice(0, 24); let i = nomes.indexOf(s); if (i < 0) i = nomes.push(s) - 1; return i; };
  const pawn = (p) => { try { return rd.getEntity(p.pawnEntityId, 'CCSPlayerPawn'); } catch { return null; } };
  const onde = (p) => { // [x, y, z, lugar]
    try {
      const q = p && p.position; if (!q || typeof q.x !== 'number') return null;
      return [Math.round(q.x / Q), Math.round(q.y / Q), Math.round(q.z / Q), iN(ler(pawn(p), 'm_szLastPlaceName'))];
    } catch { return null; }
  };
  const aquec = () => { try { return !!(rd.gameRules && rd.gameRules.isWarmup); } catch { return false; } };
  const seg = () => Math.round((rd.currentTick - at.t0) / 6.4) / 10;
  const on = (n, f) => rd.gameEvents.on(n, (e) => { try { if (at && !aquec()) f(e); } catch { /* um evento ruim não derruba a leitura */ } });

  rd.gameEvents.on('begin_new_match', () => { rounds = []; at = null; ultimo = null; });
  rd.gameEvents.on('round_freeze_end', () => {
    if (aquec()) return;
    at = { t0: rd.currentTick, l: {}, e: {}, am: {}, cg: {}, dn: {}, m: [], p: null, d: null };
    for (const p of rd.playerControllers) {
      const i = iJ(p); if (i < 0 || (p.teamNumber !== 2 && p.teamNumber !== 3)) continue;
      at.l[i] = p.teamNumber;
      const v = Number(ler(pawn(p), 'm_unCurrentEquipmentValue'));
      at.e[i] = Number.isFinite(v) ? Math.round(v / 50) : null;
    }
  });
  on('player_death', (e) => {
    const v = iJ(e.player), a = iJ(e.attackerPlayer); if (v < 0) return;
    at.m.push([seg(), a, v, a >= 0 && a !== v ? onde(e.attackerPlayer) : null, onde(e.player)]);
  });
  on('bomb_planted', (e) => { at.p = [seg(), iJ(e.player), onde(e.player)]; });
  on('bomb_defused', (e) => { at.d = [seg(), iJ(e.player)]; });
  on('player_blind', (e) => { // só cegueira causada pelo inimigo
    const v = iJ(e.player), a = e.attackerPlayer; if (v < 0 || !a || a.teamNumber === e.player.teamNumber) return;
    const c = at.cg[v] || (at.cg[v] = [0, 0]); c[0]++; c[1] += Number(e.blind_duration) || 0;
  });
  on('player_hurt', (e) => { // dano tomado do inimigo, no máximo a vida que a pessoa tinha
    const v = iJ(e.player), a = e.attackerPlayer; if (v < 0 || !a || a.teamNumber === e.player.teamNumber) return;
    at.dn[v] = Math.min(100, (at.dn[v] || 0) + (Number(e.dmg_health) || 0));
  });
  rd.on('tickend', (t) => {
    if (!at || (t - at.t0) % 32) return;
    const s = (t - at.t0) / 64; if (s < DE || s > ATE) return;
    try { for (const p of rd.playerControllers) { if (!p.isAlive) continue; const i = iJ(p); if (i < 0 || !at.l[i]) continue; const o = onde(p); if (o) (at.am[i] ||= []).push(o); } } catch { /* sem a posição */ }
  });
  rd.gameEvents.on('round_end', (e) => {
    if (!at || (e.winner !== 2 && e.winner !== 3)) return;
    at.w = e.winner; ultimo = at; rounds.push(at); at = null;
  });
  // mortes logo depois do fim do round não entram: o round já está decidido
  await rd.parseDemo(arquivo, { entities: EntityMode.ALL });
  let mapa = null; try { const h = DemoReader.parseHeader(arquivo); mapa = h.map_name || h.mapName || null; } catch { /* sem cabeçalho */ }
  if (!ultimo) throw new Error('sem rodadas');

  const n = ids.length, lista = (f) => Array.from({ length: n }, (_, i) => f(i));
  const ficou = (L) => { // lugar onde passou mais tempo: [x, y, z, lugar, % do tempo]
    if (!L || !L.length) return null;
    const c = {}; for (const o of L) (c[o[3]] ||= []).push(o);
    const g = Object.values(c).sort((a, b) => b.length - a.length)[0], md = (k) => g.map((o) => o[k]).sort((a, b) => a - b)[g.length >> 1];
    const alvo = [md(0), md(1), md(2)], d = (o) => (o[0] - alvo[0]) ** 2 + (o[1] - alvo[1]) ** 2 + (o[2] - alvo[2]) ** 2;
    const o = g.slice().sort((a, b) => d(a) - d(b))[0]; // um ponto por onde passou de verdade
    return [o[0], o[1], o[2], o[3], Math.round((g.length / L.length) * 100)];
  };
  return { v: 1, mapa, q: Q, j: ids, nomes,
    r: rounds.map((r) => ({ w: r.w === 2 ? 'T' : 'CT', l: lista((i) => (r.l[i] === 2 ? 'T' : r.l[i] === 3 ? 'C' : '-')).join(''), e: lista((i) => r.e[i] ?? null), o: lista((i) => ficou(r.am[i])), m: r.m, p: r.p, d: r.d,
      cg: Object.entries(r.cg).map(([i, c]) => [+i, c[0], Math.round(c[1] * 10) / 10]), dn: lista((i) => r.dn[i] || 0) })) };
}

// linha para a conferência no log público: só contagens e pontos do mapa, nada de jogadores
export function resumoLugares(L) {
  const s = {}; let comLugar = 0, mortes = 0;
  const poe = (o) => { if (!o) return; const k = L.nomes[o[3]]; (s[k] ||= []).push(o); };
  for (const r of L.r) { r.o.forEach(poe); for (const m of r.m) { mortes++; if (m[4]) comLugar++; poe(m[4]); } }
  const md = (a, k) => a.map((o) => o[k] * L.q).sort((x, y) => x - y)[a.length >> 1];
  return `${L.mapa || 'mapa ?'}: ${L.r.length} rounds, ${comLugar} de ${mortes} mortes com lugar, ${L.r.filter((r) => r.p && r.p[2]).length} plants | ` +
    Object.entries(s).sort((a, b) => b[1].length - a[1].length).map(([k, a]) => `${k} ${a.length} (${md(a, 0)},${md(a, 1)},${md(a, 2)})`).join('; ');
}

// pacote para o Worker: quem é quem vai separado (j); o resto vai comprimido e sem nenhum id
export function empacotar(L) {
  const { j, ...resto } = L;
  return { j, d: gzipSync(JSON.stringify(resto), { level: 9 }).toString('base64') };
}
