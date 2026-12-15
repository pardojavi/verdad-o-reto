import { CATEGORIES, kindsFor, drawCard } from './cards.js';

// ---------------------------------------------------------------------
//  Datos fijos
// ---------------------------------------------------------------------
const cfg = window.VOR_CONFIG || {};
const app = document.getElementById('app');
const KIND = { verdad: { e: '🗣️', n: 'Verdad' }, reto: { e: '🔥', n: 'Reto' } };
const DIFF = {
  1: { e: '🟢', n: 'Fácil', cls: 'd1' },
  2: { e: '🟡', n: 'Medio', cls: 'd2' },
  3: { e: '🔴', n: 'Épico', cls: 'd3' },
};
const POLL_MS = 3000;

const token = getToken();
const code = (new URLSearchParams(location.search).get('g') || '').toUpperCase().trim() || null;

let sb = null;
let channel = null;
let state = null;
let lastHtml = '';
let offset = 0;        // diferencia entre el reloj del servidor y el del móvil
let busy = false;
let qrCache = { url: null, img: null };

const ui = {
  kind: null,          // verdad/reto elegido antes de la dificultad
  star: false,         // estrella marcada antes de votar
  turnId: null,
  timeUpTurn: null,
  confetti: false,
  form: {
    host: '',
    names: ['', '', ''],
    cats: new Set(Object.keys(CATEGORIES)),
    rounds: 3,
    passes: 2,
  },
};

// ---------------------------------------------------------------------
//  Utilidades
// ---------------------------------------------------------------------
function getToken() {
  let t = localStorage.getItem('vor_token');
  if (!t) {
    const a = new Uint8Array(18);
    crypto.getRandomValues(a);
    t = Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('vor_token', t);
  }
  return t;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer;
function toast(msg, err = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 3000);
}

function gameUrl(c = code) {
  return `${location.origin}${location.pathname}?g=${c}`;
}

function cleanErr(m) {
  if (!m) return 'Algo ha fallado';
  if (/fetch|network|Load failed/i.test(m)) return 'Sin conexión. Inténtalo otra vez.';
  return m;
}

async function rpc(fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(cleanErr(error.message));
  return data;
}

// Ejecuta una acción, avisa al resto de móviles y refresca
async function act(fn, args) {
  if (busy) return undefined;
  busy = true;
  document.body.classList.add('busy');
  try {
    const d = await rpc(fn, { p_token: token, ...args });
    ping();
    if (code) await refresh();
    return d ?? true;
  } catch (e) {
    toast(e.message, true);
    return undefined;
  } finally {
    busy = false;
    document.body.classList.remove('busy');
  }
}

function ping() {
  try { channel?.send({ type: 'broadcast', event: 'u', payload: {} }); } catch { /* sin realtime: el sondeo lo cubre */ }
}

const me = () => state.players.find(p => p.id === state.me);
const player = id => state.players.find(p => p.id === id);
const now = () => Date.now() + offset;
const pts = n => `${n} pt${n === 1 ? '' : 's'}`;

// ---------------------------------------------------------------------
//  Arranque
// ---------------------------------------------------------------------
function boot() {
  if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes('TU-PROYECTO') || !window.supabase) {
    app.innerHTML = msgView('🛠️', 'Falta configurar la app',
      'Abre <b>js/config.js</b> y pon la URL y la clave de tu proyecto de Supabase. Tienes los pasos en el README.');
    return;
  }
  sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  app.addEventListener('click', onClick);
  app.addEventListener('input', onInput);
  app.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.dataset.enter) {
      e.preventDefault();
      handle(e.target.dataset.enter, e.target);
    }
  });

  if (!code) { renderHome(); return; }

  try {
    channel = sb.channel('vor-' + code, { config: { broadcast: { self: false } } });
    channel.on('broadcast', { event: 'u' }, () => refresh()).subscribe();
  } catch { channel = null; }

  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
  setInterval(tick, 250);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const s = await rpc('get_state', { p_code: code, p_token: token });
    if (!s) {
      setHtml(msgView('🤷', 'Partida no encontrada',
        'Puede que el código esté mal o que la partida haya caducado (duran 24 horas).',
        '<button class="btn-main" data-action="home">✨ Crear una partida nueva</button>'));
      return;
    }
    offset = new Date(s.server_now).getTime() - Date.now();
    const turnId = s.turn?.id ?? null;
    if (turnId !== ui.turnId) { ui.turnId = turnId; ui.kind = null; ui.star = false; }
    state = s;
    render();
  } catch (e) {
    if (!state) setHtml(msgView('📡', 'No hay conexión', esc(e.message),
      '<button class="btn-main" data-action="reload">Reintentar</button>'));
  } finally {
    refreshing = false;
  }
}

function setHtml(html) {
  if (html !== lastHtml) { app.innerHTML = html; lastHtml = html; }
}

function render() {
  const s = state;
  let html;
  if (!s.me) html = viewPick();
  else if (s.game.status === 'lobby') html = viewLobby();
  else if (s.game.status === 'playing') html = viewPlaying();
  else html = viewFinished();
  setHtml(html);
  if (s.game.status === 'finished' && s.me && !ui.confetti) { ui.confetti = true; confetti(); }
  tick();
}

// Cuenta atrás de la votación
function tick() {
  const el = document.querySelector('[data-deadline]');
  if (!el || !state?.turn) return;
  const left = Math.max(0, Math.ceil((new Date(el.dataset.deadline).getTime() - now()) / 1000));
  el.textContent = `⏱️ ${left}`;
  el.classList.toggle('low', left <= 5);
  if (left === 0 && ui.timeUpTurn !== state.turn.id) {
    ui.timeUpTurn = state.turn.id;
    setTimeout(refresh, 600);
  }
}

// ---------------------------------------------------------------------
//  Vistas
// ---------------------------------------------------------------------
function msgView(emoji, title, text, extra = '') {
  return `<div class="hero"><div class="logo">${emoji}</div><h1>${title}</h1></div>
    <div class="panel center"><p>${text}</p>${extra}</div>`;
}

function renderHome() {
  const f = ui.form;
  app.innerHTML = `
    <div class="hero">
      <div class="logo">🎲</div>
      <h1>¿Verdad o <span class="grad">Reto</span>? 2.0</h1>
      <p class="muted">Crea la partida y comparte el enlace con el grupo.</p>
    </div>

    <div class="panel">
      <h3>Tu nombre</h3>
      <input type="text" maxlength="20" placeholder="¿Cómo te llamas?" data-bind="host" value="${esc(f.host)}">
    </div>

    <div class="panel">
      <h3>¿Quién más juega?</h3>
      <div id="names">
        ${f.names.map((n, i) => `
          <div class="name-row">
            <input type="text" maxlength="20" placeholder="Jugador ${i + 2}" data-bind="name" data-i="${i}" value="${esc(n)}" data-enter="addname">
            <button class="btn-icon" data-action="delname" data-i="${i}" aria-label="Quitar">✕</button>
          </div>`).join('')}
      </div>
      <button class="btn-ghost" style="width:100%" data-action="addname">➕ Añadir jugador</button>
    </div>

    <div class="panel">
      <div class="topbar"><h3 style="margin:0">Categorías</h3>
        <button class="btn-link" data-action="allcats">${f.cats.size === Object.keys(CATEGORIES).length ? 'Quitar todas' : 'Todas'}</button>
      </div>
      <div class="chips">
        ${Object.entries(CATEGORIES).map(([k, c]) => `
          <button class="chip ${f.cats.has(k) ? 'on' : ''}" data-action="cat" data-k="${k}">
            ${c.emoji} ${c.name}<small>${c.desc}</small>
          </button>`).join('')}
      </div>
    </div>

    <div class="panel">
      <div class="stepper"><div><h3 style="margin:0">Rondas</h3><span class="muted small">Cada ronda, todos juegan una vez</span></div>
        <div class="row" style="flex:0;align-items:center;gap:6px">
          <button class="btn-icon" data-action="step" data-k="rounds" data-d="-1">−</button>
          <span class="val">${f.rounds}</span>
          <button class="btn-icon" data-action="step" data-k="rounds" data-d="1">+</button>
        </div>
      </div>
      <hr style="border:0;border-top:1px solid rgba(255,255,255,.1);margin:14px 0">
      <div class="stepper"><div><h3 style="margin:0">Comodines</h3><span class="muted small">Para cambiar de carta sin perder puntos</span></div>
        <div class="row" style="flex:0;align-items:center;gap:6px">
          <button class="btn-icon" data-action="step" data-k="passes" data-d="-1">−</button>
          <span class="val">${f.passes}</span>
          <button class="btn-icon" data-action="step" data-k="passes" data-d="1">+</button>
        </div>
      </div>
    </div>

    <button class="btn-main" data-action="create">🎉 Crear partida</button>
    <p class="muted small center">Solo se guardan los nombres. Las partidas se borran a las 24 horas.</p>`;
  lastHtml = '';
}

function viewPick() {
  const s = state;
  if (s.game.status === 'finished') {
    return msgView('🏁', 'Esta partida ya ha terminado', 'Pide a alguien que cree una nueva.',
      '<button class="btn-main" data-action="home">✨ Nueva partida</button>');
  }
  const free = s.players.filter(p => !p.claimed);
  if (!free.length) {
    return msgView('😅', 'No quedan nombres libres',
      'Pide a quien ha creado la partida que añada tu nombre o que libere el tuyo.');
  }
  return `
    <div class="hero"><div class="logo">👋</div><h1>¿Quién eres?</h1>
      <p class="muted">Partida <b>${esc(s.game.code)}</b>. Toca tu nombre para entrar.</p></div>
    <div class="pick">
      ${free.map(p => `<button class="btn-main" data-action="claim" data-id="${p.id}">${esc(p.name)}</button>`).join('')}
    </div>
    <p class="muted small center">¿No sale tu nombre? Pide a quien ha creado la partida que te añada.</p>`;
}

function qrImg(url) {
  if (qrCache.url !== url && window.qrcode) {
    const q = window.qrcode(0, 'M');
    q.addData(url);
    q.make();
    qrCache = { url, img: q.createDataURL(6, 2) };
  }
  return qrCache.img;
}

function settingsLine(g) {
  return `${g.categories.map(k => CATEGORIES[k]?.emoji || '').join(' ')} · ${g.total_rounds} ronda${g.total_rounds > 1 ? 's' : ''} · ${g.passes_per_player} comodín${g.passes_per_player === 1 ? '' : 'es'}`;
}

function viewLobby() {
  const s = state;
  const m = me();
  const isHost = m.is_host;
  const claimed = s.players.filter(p => p.claimed).length;
  const waiting = s.players.length - claimed;
  const host = s.players.find(p => p.is_host);
  const url = gameUrl();
  const img = qrImg(url);

  return `
    <div class="hero"><div class="logo">🎉</div><h1>Sala de espera</h1>
      <p class="muted">${settingsLine(s.game)}</p></div>

    <div class="panel center">
      <h3>Código de la partida</h3>
      <div class="code">${esc(s.game.code)}</div>
      ${img ? `<div class="qr"><img src="${img}" alt="Código QR para entrar en la partida"></div>` : ''}
      <div class="stack">
        <button class="btn-wa" style="width:100%" data-action="wa">📲 Enviar por WhatsApp</button>
        <div class="row">
          <button data-action="copy">🔗 Copiar enlace</button>
          ${navigator.share ? '<button data-action="share">📤 Compartir</button>' : ''}
        </div>
      </div>
    </div>

    <div class="panel">
      <h3>Jugadores · ${claimed}/${s.players.length} dentro</h3>
      <ul class="plist">
        ${s.players.map(p => `
          <li><span>${p.is_host ? '👑 ' : ''}${esc(p.name)}${p.id === s.me ? ' <span class="muted small">(tú)</span>' : ''}</span>
            <span>
              ${p.claimed ? '<span class="tag ok">✅ Dentro</span>' : '<span class="tag wait">⏳ Esperando</span>'}
              ${isHost && p.claimed && !p.is_host ? `<button class="btn-link" data-action="release" data-id="${p.id}" title="Por si ha cambiado de móvil">liberar</button>` : ''}
            </span>
          </li>`).join('')}
      </ul>
      ${isHost ? `
        <div class="name-row" style="margin-top:12px">
          <input type="text" id="addp" maxlength="20" placeholder="Añadir a alguien más" data-enter="addp">
          <button class="btn-icon" data-action="addp">➕</button>
        </div>` : ''}
    </div>

    ${isHost ? `
      <button class="btn-main" data-action="start" ${claimed < 2 ? 'disabled' : ''}>🚀 ¡Empezar! (${claimed} jugadores)</button>
      ${waiting ? `<p class="muted small center">Quien no haya entrado cuando empecéis no jugará esta partida.</p>` : ''}`
    : `<div class="waiting muted">Esperando a que <b>${esc(host?.name)}</b> empiece la partida<span class="dots"></span></div>`}`;
}

function scoresBar() {
  const s = state;
  return `<div class="scores">${s.game.turn_order.map(id => {
    const p = player(id);
    if (!p) return '';
    return `<span class="score ${s.turn?.player_id === id ? 'now' : ''} ${id === s.me ? 'me' : ''}">${esc(p.name)}<b>${p.score}</b></span>`;
  }).join('')}</div>`;
}

function cardView(t) {
  const cat = (t.card_id || '').split('-')[0];
  const c = CATEGORIES[cat];
  let hint;
  if (cat === 'probable') hint = 'Di el nombre de alguien del grupo y explica por qué.';
  else if (cat === 'prefieres') hint = 'Elige una opción y defiéndela 30 segundos. El grupo vota si le has convencido.';
  else if (t.kind === 'verdad') hint = 'Responde con sinceridad. Si el grupo cree que te escaqueas… no cumplido 😏';
  else hint = 'Cuando termines, pulsa «¡Hecho!» para que vote el grupo.';
  return `
    <div class="card">
      <div class="meta">
        <span class="k-${t.kind}">${KIND[t.kind].e} ${KIND[t.kind].n}</span>
        <span>${DIFF[t.difficulty].e} ${DIFF[t.difficulty].n} · ${t.difficulty} pt${t.difficulty > 1 ? 's' : ''}</span>
        ${c ? `<span>${c.emoji} ${c.name}</span>` : ''}
      </div>
      <div class="text">${esc(t.card_text)}</div>
      <p class="hint">${hint}</p>
    </div>`;
}

function isLastTurn() {
  const g = state.game;
  return g.current_round >= g.total_rounds && state.turn?.player_id === g.turn_order[g.turn_order.length - 1];
}

function viewPlaying() {
  const s = state;
  const t = s.turn;
  const m = me();
  if (!t) return '<div class="loading">Cargando…</div>';
  const tp = player(t.player_id);
  const mine = t.player_id === s.me;
  const isHost = m.is_host;
  const voters = s.players.filter(p => p.claimed && p.id !== t.player_id).length;
  let body = '';

  if (t.status === 'choosing') {
    if (mine) {
      const kinds = kindsFor(s.game.categories);
      const kind = ui.kind || (kinds.length === 1 ? kinds[0] : null);
      body = `
        <div class="turn-who"><div class="muted">¡Te toca!</div><div class="big">${esc(tp.name)}</div></div>
        <h3 class="center">1 · Elige</h3>
        <div class="choice">
          ${kinds.map(k => `<button class="${k} ${kind === k ? 'on' : ''}" data-action="kind" data-k="${k}">${KIND[k].e}<br>${KIND[k].n}</button>`).join('')}
        </div>
        <h3 class="center">2 · Dificultad</h3>
        <div class="diffs">
          ${[1, 2, 3].map(d => `<button class="${DIFF[d].cls}" data-action="diff" data-d="${d}" ${kind ? '' : 'disabled'}>
            <span>${DIFF[d].e} ${DIFF[d].n}</span><span>${d} pt${d > 1 ? 's' : ''}</span></button>`).join('')}
        </div>
        ${kind ? '' : '<p class="muted small center">Primero elige verdad o reto.</p>'}`;
    } else {
      body = `
        <div class="turn-who"><div class="muted">Le toca a</div><div class="big">${esc(tp.name)}</div></div>
        <div class="waiting muted">Está eligiendo verdad o reto<span class="dots"></span></div>`;
    }
  } else if (t.status === 'doing') {
    body = `<div class="turn-who"><div class="muted">${mine ? '¡Tu carta!' : 'Le toca a'}</div><div class="big">${esc(tp.name)}</div></div>
      ${cardView(t)}`;
    if (mine) {
      body += `
        <div class="stack">
          <button class="btn-main" data-action="done">✅ ¡Hecho! Que voten</button>
          <button class="btn-ghost" style="width:100%" data-action="pass" ${m.passes_left > 0 ? '' : 'disabled'}>
            🃏 Usar comodín y cambiar carta (${m.passes_left})</button>
          <div class="center"><button class="btn-link" data-action="report">🚩 Esta carta no me parece bien</button></div>
        </div>`;
    } else {
      body += `<div class="waiting muted">Mirad a ${esc(tp.name)}… cuando acabe, os tocará votar<span class="dots"></span></div>`;
    }
  } else if (t.status === 'voting') {
    const voted = t.voted.includes(s.me);
    body = `<div class="turn-who"><div class="muted">¿Lo ha cumplido?</div><div class="big">${esc(tp.name)}</div></div>
      <div class="timer" data-deadline="${t.vote_deadline}"></div>`;
    if (mine) {
      body += `${cardView(t)}<div class="waiting muted">El grupo está votando (${t.vote_count}/${voters})<span class="dots"></span></div>`;
    } else if (voted) {
      body += `<div class="waiting"><div style="font-size:2.5rem">🗳️</div><p>¡Voto enviado!</p>
        <p class="muted">Esperando al resto (${t.vote_count}/${voters})<span class="dots"></span></p></div>`;
    } else {
      body += `
        <p class="center muted small" style="margin-top:0">«${esc(t.card_text)}»</p>
        <div class="vote">
          <button class="btn-green" data-action="vote" data-v="1">✅<br>Cumplido</button>
          <button class="btn-red" data-action="vote" data-v="0">❌<br>No cumplido</button>
        </div>
        <button class="star-toggle ${ui.star ? 'on' : ''}" data-action="star">⭐ ${ui.star ? '¡Estrella marcada!' : '¿Lo ha bordado? Dale estrella'}</button>
        <p class="muted small center">Si la mitad o más le da estrella, gana +1 punto extra.</p>`;
    }
  } else if (t.status === 'resolved') {
    body = `
      <div class="turn-who"><div class="big">${esc(tp.name)}</div></div>
      <div class="result ${t.approved ? 'ok' : 'ko'}">
        <div class="big">${t.approved ? '✅ ¡CUMPLIDO!' : '❌ NO CUMPLIDO'}</div>
        <div class="pts">${t.approved ? `+${t.points} punto${t.points === 1 ? '' : 's'}` : '0 puntos'}${t.approved && t.points > t.difficulty ? ' (⭐ bonus)' : ''}</div>
        <div class="small" style="margin-top:8px">${t.yes_votes} ✅ · ${t.no_votes} ❌ · ${t.stars} ⭐</div>
      </div>`;
    if (mine || isHost) {
      body += `<button class="btn-main" data-action="next">${isLastTurn() ? '🏆 Ver resultados' : '➡️ Siguiente turno'}</button>`;
    } else {
      body += `<div class="waiting muted">Esperando a que ${esc(tp.name)} pase el turno<span class="dots"></span></div>`;
    }
  }

  const skip = isHost && t.status !== 'resolved'
    ? `<div class="footer"><button class="btn-link" data-action="skip">⏭️ Saltar este turno (anfitrión)</button></div>` : '';

  return `
    <div class="topbar">
      <span class="round">Ronda ${s.game.current_round}/${s.game.total_rounds}</span>
      <span class="muted small">🃏 ${m.passes_left} · ${esc(m.name)}</span>
    </div>
    ${scoresBar()}
    ${body}
    ${skip}`;
}

function awards() {
  const s = state;
  const tally = fn => {
    const m = {};
    for (const h of s.history) {
      const v = fn(h);
      if (v) m[h.player_id] = (m[h.player_id] || 0) + v;
    }
    let best = null; let bv = 0;
    for (const [k, v] of Object.entries(m)) if (v > bv) { best = k; bv = v; }
    return best && player(best) ? { name: player(best).name, v: bv } : null;
  };
  return [
    ['👑', 'Rey/Reina del salseo', ['verdad superada', 'verdades superadas'], tally(h => h.kind === 'verdad' && h.approved ? 1 : 0)],
    ['🔥', 'Máquina de retos', ['reto cumplido', 'retos cumplidos'], tally(h => h.kind === 'reto' && h.approved ? 1 : 0)],
    ['🦁', 'Más valiente', ['carta épica elegida', 'cartas épicas elegidas'], tally(h => h.difficulty === 3 ? 1 : 0)],
    ['⭐', 'Estrella del show', ['estrella recibida', 'estrellas recibidas'], tally(h => h.stars)],
    ['🃏', 'Rey/Reina del comodín', ['comodín gastado', 'comodines gastados'], tally(h => h.passes_used)],
  ].filter(a => a[3]);
}

function viewFinished() {
  const s = state;
  const m = me();
  const rank = [...s.players].sort((a, b) => b.score - a.score);
  const pod = (p, cls, medal) => p
    ? `<div class="col ${cls}"><div class="medal">${medal}</div><div class="nm">${esc(p.name)}</div><div>${pts(p.score)}</div></div>`
    : '<div></div>';
  const aw = awards();

  return `
    <div class="hero"><div class="logo">🏆</div><h1>¡Fin de la partida!</h1></div>
    <div class="podium">
      ${pod(rank[1], 'p2', '🥈')}${pod(rank[0], 'p1', '🥇')}${pod(rank[2], 'p3', '🥉')}
    </div>

    <div class="panel">
      <h3>Clasificación</h3>
      <ul class="plist ranking">
        ${rank.map((p, i) => `<li><span>${i + 1}. ${esc(p.name)}${p.id === s.me ? ' <span class="muted small">(tú)</span>' : ''}</span><span>${pts(p.score)}</span></li>`).join('')}
      </ul>
    </div>

    ${aw.length ? `<div class="panel"><h3>Premios</h3><div class="awards">
      ${aw.map(([e, t, d, w]) => `<div class="award"><span class="e">${e}</span><div><b>${t}: ${esc(w.name)}</b><span class="muted small">${w.v} ${d[w.v === 1 ? 0 : 1]}</span></div></div>`).join('')}
    </div></div>` : ''}

    <div class="stack">
      ${s.game.rematch_code
        ? `<button class="btn-main" data-action="gorematch">🔁 Ir a la revancha</button>`
        : m.is_host
          ? `<button class="btn-main" data-action="rematch">🔁 ¡Revancha!</button>`
          : `<div class="waiting muted">Si el anfitrión pide revancha, te aparecerá aquí<span class="dots"></span></div>`}
      <button class="btn-ghost" style="width:100%" data-action="home">✨ Nueva partida</button>
    </div>`;
}

function confetti() {
  const colors = ['#facc15', '#ec4899', '#7c3aed', '#22c55e', '#0ea5e9', '#f97316'];
  for (let i = 0; i < 90; i++) {
    const c = document.createElement('div');
    c.className = 'confetti';
    c.style.left = Math.random() * 100 + 'vw';
    c.style.background = colors[i % colors.length];
    c.style.animationDuration = 2 + Math.random() * 2.5 + 's';
    c.style.animationDelay = Math.random() * 0.8 + 's';
    document.body.appendChild(c);
    setTimeout(() => c.remove(), 6000);
  }
}

// ---------------------------------------------------------------------
//  Eventos
// ---------------------------------------------------------------------
function onInput(e) {
  const b = e.target.dataset.bind;
  if (b === 'host') ui.form.host = e.target.value;
  if (b === 'name') ui.form.names[+e.target.dataset.i] = e.target.value;
}

function onClick(e) {
  const el = e.target.closest('[data-action]');
  if (el && !el.disabled) handle(el.dataset.action, el);
}

function otherNames() {
  return state.players.filter(p => p.id !== state.turn.player_id).map(p => p.name);
}

async function handle(action, el) {
  const f = ui.form;
  const t = state?.turn;
  switch (action) {
    // --- Crear partida ---
    case 'addname':
      if (f.names.length >= 11) { toast('Máximo 12 jugadores', true); return; }
      f.names.push('');
      renderHome();
      app.querySelector(`[data-bind=name][data-i="${f.names.length - 1}"]`)?.focus();
      return;
    case 'delname':
      f.names.splice(+el.dataset.i, 1);
      renderHome();
      return;
    case 'cat':
      f.cats.has(el.dataset.k) ? f.cats.delete(el.dataset.k) : f.cats.add(el.dataset.k);
      renderHome();
      return;
    case 'allcats':
      f.cats = f.cats.size === Object.keys(CATEGORIES).length ? new Set() : new Set(Object.keys(CATEGORIES));
      renderHome();
      return;
    case 'step': {
      const k = el.dataset.k;
      const [min, max] = k === 'rounds' ? [1, 20] : [0, 5];
      f[k] = Math.min(max, Math.max(min, f[k] + +el.dataset.d));
      renderHome();
      return;
    }
    case 'create': {
      const host = f.host.trim();
      const names = f.names.map(n => n.trim()).filter(Boolean);
      if (!host) { toast('Escribe tu nombre', true); return; }
      if (!names.length) { toast('Añade al menos a otra persona', true); return; }
      if (!f.cats.size) { toast('Elige al menos una categoría', true); return; }
      const d = await act('create_game', {
        p_host_name: host, p_names: names, p_categories: [...f.cats],
        p_rounds: f.rounds, p_passes: f.passes,
      });
      if (d?.code) location.href = gameUrl(d.code);
      return;
    }

    // --- Sala de espera ---
    case 'claim':
      await act('claim_player', { p_code: code, p_player: el.dataset.id });
      return;
    case 'copy':
      try { await navigator.clipboard.writeText(gameUrl()); toast('¡Enlace copiado! 📋'); }
      catch { prompt('Copia este enlace:', gameUrl()); }
      return;
    case 'share':
      try { await navigator.share({ title: '¿Verdad o Reto?', text: '¡Únete a la partida!', url: gameUrl() }); } catch { /* cancelado */ }
      return;
    case 'wa':
      window.open('https://wa.me/?text=' + encodeURIComponent(`🎲 ¡Únete a la partida de Verdad o Reto! Entra aquí y elige tu nombre: ${gameUrl()}`), '_blank');
      return;
    case 'release':
      if (confirm('¿Liberar este nombre? Esa persona tendrá que volver a entrar con el enlace.')) {
        await act('release_player', { p_player: state.me, p_target: el.dataset.id });
      }
      return;
    case 'addp': {
      const inp = document.getElementById('addp');
      const name = inp?.value.trim();
      if (!name) return;
      if (await act('add_player', { p_player: state.me, p_name: name })) toast(`${name} añadido/a`);
      return;
    }
    case 'start':
      await act('start_game', { p_player: state.me });
      return;

    // --- Turno ---
    case 'kind':
      ui.kind = el.dataset.k;
      render();
      return;
    case 'diff': {
      const kinds = kindsFor(state.game.categories);
      const kind = ui.kind || kinds[0];
      const card = drawCard(state.game.categories, kind, +el.dataset.d, state.game.used_cards, otherNames());
      if (!card) { toast('No hay cartas para esta elección', true); return; }
      await act('choose_card', {
        p_player: state.me, p_turn: t.id, p_kind: kind, p_difficulty: +el.dataset.d,
        p_card_id: card.id, p_card_text: card.text,
      });
      return;
    }
    case 'pass':
    case 'report': {
      if (action === 'report' && !confirm('¿Cambiar esta carta y avisar de que no está bien? No gasta comodín.')) return;
      const card = drawCard(state.game.categories, t.kind, t.difficulty, state.game.used_cards, otherNames());
      if (!card) return;
      if (await act('swap_card', {
        p_player: state.me, p_turn: t.id, p_reason: action === 'pass' ? 'pass' : 'report',
        p_card_id: card.id, p_card_text: card.text,
      }) && action === 'report') toast('Gracias, la revisaremos 🙏');
      return;
    }
    case 'done':
      await act('start_voting', { p_player: state.me, p_turn: t.id });
      return;
    case 'star':
      ui.star = !ui.star;
      render();
      return;
    case 'vote':
      await act('cast_vote', { p_player: state.me, p_turn: t.id, p_approve: el.dataset.v === '1', p_star: ui.star });
      return;
    case 'next':
      await act('next_turn', { p_player: state.me, p_turn: t.id });
      return;
    case 'skip':
      if (confirm('¿Saltar este turno? Nadie gana puntos.')) await act('next_turn', { p_player: state.me, p_turn: t.id });
      return;

    // --- Final ---
    case 'rematch': {
      const d = await act('rematch', { p_player: state.me });
      if (d?.code) location.href = gameUrl(d.code);
      return;
    }
    case 'gorematch':
      location.href = gameUrl(state.game.rematch_code);
      return;
    case 'home':
      location.href = location.pathname;
      return;
    case 'reload':
      location.reload();
      return;
  }
}

boot();
