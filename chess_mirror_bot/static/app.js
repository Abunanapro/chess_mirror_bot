// =========================================================
// ChessMirror AI · Frontend
// =========================================================

// Piezas oficiales de Chess.com (set Neo), descargadas a /static/pieces/neo
// para que funcionen sin conexion y sin depender de su CDN.
const PIECE_FILES = {
  wK: "wk", wQ: "wq", wR: "wr", wB: "wb", wN: "wn", wP: "wp",
  bK: "bk", bQ: "bq", bR: "br", bB: "bb", bN: "bn", bP: "bp",
};

const PIECE_SVGS = {};
Object.entries(PIECE_FILES).forEach(([code, file]) => {
  PIECE_SVGS[code] =
    `<img class="piece-svg" src="/static/pieces/neo/${file}.png" alt="${code}" draggable="false"/>`;
});

const BADGES = {
  brilliant: { sym: "!!", cls: "badge-brilliant", label: "Brillante" },
  great: { sym: "!", cls: "badge-great", label: "Genial" },
  best: { sym: "★", cls: "badge-best", label: "Mejor jugada" },
  excellent: { sym: "✓", cls: "badge-excellent", label: "Excelente" },
  good: { sym: "✓", cls: "badge-good", label: "Buena" },
  inaccuracy: { sym: "?!", cls: "badge-inaccuracy", label: "Imprecisión" },
  mistake: { sym: "?", cls: "badge-mistake", label: "Error" },
  blunder: { sym: "??", cls: "badge-blunder", label: "Error grave" },
  miss: { sym: "✗", cls: "badge-miss", label: "Ocasión perdida" },
};

const BADGE_ORDER = ["brilliant", "great", "best", "excellent", "good",
  "inaccuracy", "mistake", "blunder", "miss"];

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

// ---------------- Sonidos ----------------
const AudioCtx = window.AudioContext || window.webkitAudioContext;
let actx = null;
function playSound(type) {
  if (!appState.sound) return;
  try {
    if (!actx) actx = new AudioCtx();
    const osc = actx.createOscillator();
    const gain = actx.createGain();
    osc.connect(gain);
    gain.connect(actx.destination);
    const now = actx.currentTime;
    if (type === "capture") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.exponentialRampToValueAtTime(80, now + 0.09);
      gain.gain.setValueAtTime(0.22, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.09);
      osc.start(now); osc.stop(now + 0.09);
    } else if (type === "check") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(300, now + 0.14);
      gain.gain.setValueAtTime(0.15, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.14);
      osc.start(now); osc.stop(now + 0.14);
    } else if (type === "bad") {
      osc.type = "square";
      osc.frequency.setValueAtTime(160, now);
      osc.frequency.exponentialRampToValueAtTime(70, now + 0.16);
      gain.gain.setValueAtTime(0.13, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.16);
      osc.start(now); osc.stop(now + 0.16);
    } else {
      osc.type = "sine";
      osc.frequency.setValueAtTime(175, now);
      osc.frequency.exponentialRampToValueAtTime(110, now + 0.06);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.06);
      osc.start(now); osc.stop(now + 0.06);
    }
  } catch (e) { /* silencio */ }
}

// ---------------- Estado global ----------------
const appState = {
  game: null,
  profile: null,
  profiles: [],
  botProfile: "",
  spyUsername: "",
  spyProfile: null,
  config: { bot: {} },
  orientation: "white",
  selectedSq: null,
  rightMarked: new Set(),
  viewPly: null,
  busy: false,
  startingGame: false,
  analysis: null,
  analysisPly: 0,
  analysisMode: false,
  analysisJobId: null,
  pollTimer: null,
  bulkJobId: null,
  bulkTimer: null,
  bulkUsername: "",
  arrow: null,
  showBadges: true,
  showArrows: true,
  sound: true,
  botFight: { active: false, timer: null, white: "", black: "" },
  lastAnimPly: null,
  lastAnimKey: null,
};

const EXPECTED_APP_VERSION = "2.4.0";

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];
const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"];

function botCfg() {
  return appState.config.bot || {};
}

function fenToBoardMap(fen) {
  const map = {};
  const rows = (fen || START_FEN).split(" ")[0].split("/");
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of rows[r] || "") {
      if (ch >= "1" && ch <= "8") {
        f += parseInt(ch, 10);
      } else {
        const color = ch === ch.toUpperCase() ? "w" : "b";
        const type = ch.toUpperCase();
        map[FILES[f] + RANKS[r]] = color + type;
        f++;
      }
    }
  }
  return map;
}

function cpToPct(cp) {
  const clamped = Math.max(-1000, Math.min(1000, cp || 0));
  return 50 + 50 * (2 / (1 + Math.exp(-0.004 * clamped)) - 1);
}

function formatEval(cp) {
  if (Math.abs(cp) >= 9000) {
    const m = Math.max(1, 10000 - Math.abs(cp));
    return (cp > 0 ? "+M" : "-M") + m;
  }
  const pawns = (cp / 100).toFixed(1);
  return cp > 0 ? `+${pawns}` : `${pawns}`;
}

function updateEvalBar(cp) {
  const whitePct = cpToPct(cp);
  document.getElementById("evalBlackFill").style.height = `${(100 - whitePct).toFixed(1)}%`;
  document.getElementById("evalLabel").textContent = formatEval(cp || 0);
}

// ---------------- Estado del tablero mostrado ----------------
function getDisplay() {
  if (appState.analysisMode && appState.analysis) {
    const moves = appState.analysis.moves || [];
    if (appState.analysisPly <= 0 || !moves.length) {
      return { fen: START_FEN, from: null, to: null, eval_cp: 20, badge: null, move: null, interactive: false, best: null };
    }
    const m = moves[Math.min(appState.analysisPly, moves.length) - 1];
    const showBest = ["inaccuracy", "mistake", "blunder", "miss"].includes(m.badge) && m.best_uci;
    return {
      fen: m.fen,
      from: m.from,
      to: m.to,
      eval_cp: m.eval_cp,
      badge: m.badge,
      move: m,
      interactive: false,
      best: showBest ? { from: m.best_uci.slice(0, 2), to: m.best_uci.slice(2, 4) } : null,
    };
  }

  const g = appState.game;
  if (!g) {
    return { fen: START_FEN, from: null, to: null, eval_cp: 20, badge: null, move: null, interactive: false, best: null };
  }
  const hist = g.history || [];
  if (appState.viewPly !== null && appState.viewPly < hist.length) {
    if (appState.viewPly === 0) {
      return { fen: g.start_fen || START_FEN, from: null, to: null, eval_cp: 20, badge: null, move: null, interactive: false, best: null };
    }
    const m = hist[appState.viewPly - 1];
    return {
      fen: m.fen, from: m.from, to: m.to, eval_cp: m.eval_cp,
      badge: m.badge, move: m, interactive: false,
      best: ["inaccuracy", "mistake", "blunder", "miss"].includes(m.badge) && m.best_uci
        ? { from: m.best_uci.slice(0, 2), to: m.best_uci.slice(2, 4) } : null,
    };
  }

  const last = hist.length ? hist[hist.length - 1] : null;
  return {
    fen: g.fen,
    from: last ? last.from : null,
    to: last ? last.to : null,
    eval_cp: g.eval_cp,
    badge: last ? last.badge : null,
    move: last,
    interactive: !g.is_game_over && !g.bot_vs_bot && g.turn === g.player_color && !appState.busy,
    best: appState.arrow,
  };
}

// ---------------- Banners de jugador ----------------
function renderPlayerBars() {
  const g = appState.game;
  if (!g) return;

  const prof = appState.profile;
  const userName = prof ? prof.username : "Jugador Local";
  const userElo = prof ? `ELO est. ${prof.estimated_elo}` : "Sin perfil importado";
  const userAvatarHtml = prof && prof.avatar
    ? `<img src="${prof.avatar}" alt="avatar"/>`
    : "👤";

  const isFight = Boolean(g.bot_vs_bot || (g.white_bot && g.black_bot));
  let topName, topSub, topAvatar, bottomName, bottomSub, bottomAvatar;

  if (isFight) {
    const whiteName = g.white_bot || "Bot blancas";
    const blackName = g.black_bot || "Bot negras";
    const wProf = profileByUsername(whiteName);
    const bProf = profileByUsername(blackName);
    const whiteSub = `Bot · blancas${wProf && wProf.estimated_elo ? " · " + wProf.estimated_elo + " ELO" : ""}`;
    const blackSub = `Bot · negras${bProf && bProf.estimated_elo ? " · " + bProf.estimated_elo + " ELO" : ""}`;
    const topIsWhite = appState.orientation === "white";
    topName = topIsWhite ? blackName : whiteName;
    topSub = topIsWhite ? blackSub : whiteSub;
    bottomName = topIsWhite ? whiteName : blackName;
    bottomSub = topIsWhite ? whiteSub : blackSub;
    topAvatar = "🤖";
    bottomAvatar = "🤖";
  } else {
    const botProfileName = g.bot_profile || "";
    const botName = botProfileName || botCfg().name || "ChessMirror Bot";
    const botSub = botProfileName
      ? `Imitando a ${botProfileName} · ${String(g.mode || "adaptive").toUpperCase()}`
      : `Modo: ${String(g.mode || "adaptive").toUpperCase()}`;

    const topIsBlack = appState.orientation === "white";
    const topIsBot = (topIsBlack && g.player_color === "white") || (!topIsBlack && g.player_color === "black");

    topName = topIsBot ? botName : userName;
    topSub = topIsBot ? botSub : userElo;
    topAvatar = topIsBot ? "🤖" : userAvatarHtml;
    bottomName = topIsBot ? userName : botName;
    bottomSub = topIsBot ? userElo : botSub;
    bottomAvatar = topIsBot ? userAvatarHtml : "🤖";
  }

  document.getElementById("topName").textContent = topName;
  document.getElementById("topSub").textContent = topSub;
  document.getElementById("topAvatar").innerHTML = topAvatar;
  document.getElementById("bottomName").textContent = bottomName;
  document.getElementById("bottomSub").textContent = bottomSub;
  document.getElementById("bottomAvatar").innerHTML = bottomAvatar;

  const renderCaps = (list, adv) => {
    let html = list.map(p => `<span class="cap-mini">${PIECE_SVGS[p] || ""}</span>`).join("");
    if (adv > 0) html += `<span class="mat-adv">+${adv}</span>`;
    return html;
  };

  const topIsBlack = appState.orientation === "white";
  const diff = g.material_diff || 0;
  if (topIsBlack) {
    document.getElementById("topCaptured").innerHTML = renderCaps(g.captured_by_black || [], diff < 0 ? -diff : 0);
    document.getElementById("bottomCaptured").innerHTML = renderCaps(g.captured_by_white || [], diff > 0 ? diff : 0);
  } else {
    document.getElementById("topCaptured").innerHTML = renderCaps(g.captured_by_white || [], diff > 0 ? diff : 0);
    document.getElementById("bottomCaptured").innerHTML = renderCaps(g.captured_by_black || [], diff < 0 ? -diff : 0);
  }
}

// ---------------- Flechas ----------------
function squareCenter(name) {
  const file = FILES.indexOf(name[0]);
  const rank = parseInt(name[1], 10) - 1;
  let x = file + 0.5;
  let y = 7 - rank + 0.5;
  if (appState.orientation === "black") {
    x = 7 - x;
    y = 7 - y;
  }
  return { x, y };
}

function drawArrow(arrow) {
  const svg = document.getElementById("arrowLayer");
  if (!arrow || !appState.showArrows) {
    svg.innerHTML = "";
    return;
  }
  const a = squareCenter(arrow.from);
  const b = squareCenter(arrow.to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.05) { svg.innerHTML = ""; return; }
  const ux = dx / len, uy = dy / len;
  const startX = a.x + ux * 0.30, startY = a.y + uy * 0.30;
  const endX = b.x - ux * 0.32, endY = b.y - uy * 0.32;
  const head = 0.32, half = 0.19;
  const px = -uy, py = ux;
  const color = arrow.color || "#81b64c";
  svg.innerHTML =
    `<line x1="${startX}" y1="${startY}" x2="${endX}" y2="${endY}" stroke="${color}" stroke-width="0.17" stroke-linecap="round" opacity="0.88"/>` +
    `<polygon points="${endX},${endY} ${endX - ux * head + px * half},${endY - uy * head + py * half} ${endX - ux * head - px * half},${endY - uy * head - py * half}" fill="${color}" opacity="0.9"/>`;
}

// ---------------- Render del tablero ----------------
function renderBoard(displayOverride) {
  const boardEl = document.getElementById("chessboard");
  boardEl.innerHTML = "";
  const disp = displayOverride || getDisplay();
  const map = fenToBoardMap(disp.fen);
  updateEvalBar(disp.eval_cp);

  const g = appState.game;
  const legalTargets = new Map();
  if (disp.interactive && appState.selectedSq && g) {
    for (const mv of g.legal_moves) {
      if (mv.from === appState.selectedSq) legalTargets.set(mv.to, mv);
    }
  }

  const rankOrder = appState.orientation === "white" ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const fileOrder = appState.orientation === "white" ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];

  for (let rIdx = 0; rIdx < 8; rIdx++) {
    for (let fIdx = 0; fIdx < 8; fIdx++) {
      const r = rankOrder[rIdx];
      const f = fileOrder[fIdx];
      const sqName = FILES[f] + RANKS[r];
      const isLight = (r + f) % 2 === 0;

      const sqDiv = document.createElement("div");
      sqDiv.className = `sq ${isLight ? "light" : "dark"}`;
      sqDiv.dataset.sq = sqName;

      if (disp.from === sqName || disp.to === sqName) sqDiv.classList.add("last-move");
      if (appState.selectedSq === sqName) sqDiv.classList.add("selected");
      if (appState.rightMarked.has(sqName)) sqDiv.classList.add("right-marked");
      if (disp.interactive && g && g.in_check_sq === sqName) sqDiv.classList.add("in-check");

      if (fIdx === 0) {
        const sp = document.createElement("span");
        sp.className = "coord-rank";
        sp.textContent = RANKS[r];
        sqDiv.appendChild(sp);
      }
      if (rIdx === 7) {
        const sp = document.createElement("span");
        sp.className = "coord-file";
        sp.textContent = FILES[f];
        sqDiv.appendChild(sp);
      }

      const pieceCode = map[sqName];
      if (pieceCode && PIECE_SVGS[pieceCode]) {
        sqDiv.insertAdjacentHTML("beforeend", PIECE_SVGS[pieceCode]);
      }

      if (legalTargets.has(sqName)) {
        const ind = document.createElement("div");
        ind.className = pieceCode ? "legal-ring" : "legal-dot";
        sqDiv.appendChild(ind);
      }

      // Insignia de calidad de la jugada sobre la casilla de destino
      if (appState.showBadges && disp.badge && disp.to === sqName && BADGES[disp.badge]) {
        const info = BADGES[disp.badge];
        const badgeEl = document.createElement("div");
        badgeEl.className = `move-badge ${info.cls}`;
        badgeEl.textContent = info.sym;
        const mv = disp.move || {};
        badgeEl.title = `${info.label}` +
          (mv.cp_loss !== undefined ? ` · pérdida ${mv.cp_loss} cp` : "") +
          (mv.best_san ? ` · mejor: ${mv.best_san}` : "");
        sqDiv.appendChild(badgeEl);
      }

      sqDiv.addEventListener("click", () => onSquareClick(sqName, disp, map));
      sqDiv.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (appState.rightMarked.has(sqName)) appState.rightMarked.delete(sqName);
        else appState.rightMarked.add(sqName);
        renderBoard();
      });

      sqDiv.addEventListener("mousedown", (e) => {
        if (e.button !== 0 || !disp.interactive || !g) return;
        const p = map[sqName];
        const myPrefix = g.player_color === "white" ? "w" : "b";
        if (p && p.startsWith(myPrefix)) appState.dragFrom = sqName;
      });
      sqDiv.addEventListener("mouseup", (e) => {
        if (e.button !== 0 || !appState.dragFrom) return;
        const from = appState.dragFrom;
        appState.dragFrom = null;
        if (from !== sqName) tryMove(from, sqName);
      });

      boardEl.appendChild(sqDiv);
    }
  }

  // Flechas: mejor jugada en revisión o pista
  let arrow = null;
  if (appState.analysisMode && disp.best) {
    arrow = { ...disp.best, color: "#81b64c" };
  } else if (!appState.analysisMode && appState.arrow) {
    arrow = appState.arrow;
  }
  drawArrow(arrow);

  handleMoveAnimation(disp, Boolean(displayOverride));
}

// ---------------- Animación de las piezas ----------------
const MOVE_ANIM_MS = 190;

function boardPos(name) {
  const file = FILES.indexOf(name[0]);
  const rank = parseInt(name[1], 10) - 1;
  return appState.orientation === "white"
    ? { x: file, y: 7 - rank }
    : { x: 7 - file, y: rank };
}

function slideGhost(boardEl, fen, fromSq, toSq) {
  const pieceCode = fenToBoardMap(fen)[toSq];
  if (!pieceCode || !PIECE_SVGS[pieceCode]) return null;

  const from = boardPos(fromSq);
  const to = boardPos(toSq);
  if (from.x === to.x && from.y === to.y) return null;

  const ghost = document.createElement("div");
  ghost.className = "move-ghost";
  ghost.style.left = `${to.x * 12.5}%`;
  ghost.style.top = `${to.y * 12.5}%`;
  ghost.innerHTML = PIECE_SVGS[pieceCode];
  ghost.style.transform =
    `translate(${(from.x - to.x) * 100}%, ${(from.y - to.y) * 100}%)`;
  boardEl.appendChild(ghost);

  // La pieza real del destino se oculta mientras el fantasma llega.
  const destSq = boardEl.querySelector(`.sq[data-sq="${toSq}"]`);
  if (destSq) destSq.classList.add("piece-incoming");

  ghost.getBoundingClientRect(); // fuerza el reflow antes de animar
  ghost.style.transition = `transform ${MOVE_ANIM_MS}ms cubic-bezier(0.2, 0.7, 0.3, 1)`;
  ghost.style.transform = "translate(0, 0)";
  return { ghost, destSq };
}

function animateMove(disp) {
  const move = disp.move;
  if (!move || !move.from || !move.to) return;
  const boardEl = document.getElementById("chessboard");
  const animations = [];
  const main = slideGhost(boardEl, disp.fen, move.from, move.to);
  if (main) animations.push(main);

  // Enroque: la torre también se desplaza, no solo el rey.
  const uci = move.uci || "";
  const isCastle = uci.length >= 4 && uci[0] === "e" &&
    (uci.slice(2, 4) === "g" || uci.slice(2, 4) === "c") &&
    (uci[1] === "1" || uci[1] === "8");
  if (isCastle) {
    const rank = uci[1];
    const kingside = uci[2] === "g";
    const rookFrom = (kingside ? "h" : "a") + rank;
    const rookTo = (kingside ? "f" : "d") + rank;
    const rookAnim = slideGhost(boardEl, disp.fen, rookFrom, rookTo);
    if (rookAnim) animations.push(rookAnim);
  }

  if (!animations.length) return;
  window.setTimeout(() => {
    animations.forEach(({ ghost, destSq }) => {
      ghost.remove();
      if (destSq) destSq.classList.remove("piece-incoming");
    });
  }, MOVE_ANIM_MS + 30);
}

// Reproduce las jugadas nuevas una detrás de otra (tu jugada y la respuesta).
function playMoveSequence(moves) {
  if (!moves.length) return;
  appState.busy = true;
  let i = 0;
  const step = () => {
    if (i >= moves.length) {
      appState.busy = false;
      renderBoard();
      return;
    }
    const mv = moves[i++];
    const disp = {
      fen: mv.fen,
      from: mv.from,
      to: mv.to,
      eval_cp: mv.eval_cp,
      badge: null,
      move: mv,
      interactive: false,
      best: null,
    };
    renderBoard(disp);
    animateMove(disp);
    if (i < moves.length) window.setTimeout(step, MOVE_ANIM_MS + 45);
    else window.setTimeout(() => {
      appState.busy = false;
      renderBoard();
    }, MOVE_ANIM_MS + 25);
  };
  step();
}

function handleMoveAnimation(disp, isOverride) {
  const g = appState.game;
  if (!g) return;
  const hist = g.history || [];

  if (!appState.analysisMode && appState.viewPly === null) {
    // Primera pintura (cargar la página): no animamos lo que ya estaba.
    if (appState.lastAnimPly === null) {
      appState.lastAnimPly = hist.length;
      appState.lastAnimKey = `${disp.fen}|${disp.move ? disp.move.uci : ""}`;
      return;
    }
    if (hist.length > appState.lastAnimPly) {
      const pending = hist.slice(appState.lastAnimPly);
      appState.lastAnimPly = hist.length;
      if (!isOverride) {
        playMoveSequence(pending);
        return;
      }
    } else if (hist.length < appState.lastAnimPly) {
      appState.lastAnimPly = hist.length;
    }
  }

  const key = `${disp.fen}|${disp.move ? disp.move.uci : ""}`;
  if (!isOverride && appState.lastAnimKey !== null &&
      key !== appState.lastAnimKey &&
      (appState.analysisMode || appState.viewPly !== null)) {
    animateMove(disp);
  }
  appState.lastAnimKey = key;
}

// ---------------- Interacción ----------------
function onSquareClick(sqName, disp, map) {
  appState.rightMarked.clear();
  if (!disp.interactive) return;

  const g = appState.game;
  if (!g) return;
  const myPrefix = g.player_color === "white" ? "w" : "b";
  const pieceHere = map[sqName];

  if (appState.selectedSq) {
    if (appState.selectedSq === sqName) {
      appState.selectedSq = null;
      renderBoard();
      return;
    }
    const matching = g.legal_moves.filter(m => m.from === appState.selectedSq && m.to === sqName);
    if (matching.length > 0) {
      tryMove(appState.selectedSq, sqName);
      return;
    }
  }

  appState.selectedSq = (pieceHere && pieceHere.startsWith(myPrefix)) ? sqName : null;
  renderBoard();
}

function tryMove(fromSq, toSq) {
  const g = appState.game;
  if (!g) return;
  const matching = g.legal_moves.filter(m => m.from === fromSq && m.to === toSq);
  if (matching.length === 0) return;
  if (matching.some(m => m.promotion)) {
    openPromoModal(fromSq, toSq, g.player_color === "white" ? "w" : "b");
    return;
  }
  sendMove(matching[0].uci, matching[0].san);
}

function openPromoModal(fromSq, toSq, prefix) {
  const modal = document.getElementById("promoModal");
  const box = document.getElementById("promoChoices");
  box.innerHTML = "";
  ["q", "r", "b", "n"].forEach(p => {
    const btn = document.createElement("button");
    btn.className = "promo-choice";
    btn.innerHTML = PIECE_SVGS[prefix + p.toUpperCase()];
    btn.onclick = () => {
      modal.classList.add("hidden");
      sendMove(fromSq + toSq + p, "");
    };
    box.appendChild(btn);
  });
  modal.classList.remove("hidden");
}

function qualityText(badge, cpLoss, bestSan) {
  const info = BADGES[badge] || { label: "Jugada" };
  let extra = "";
  if (badge === "blunder" || badge === "mistake") {
    extra = ` Perdiste ${(cpLoss / 100).toFixed(1)} de ventaja.`;
    if (bestSan) extra += ` Mejor era ${bestSan}.`;
  } else if (badge === "inaccuracy") {
    extra = bestSan ? ` Había algo mejor: ${bestSan}.` : "";
  } else if (badge === "miss") {
    extra = " Dejaste escapar una oportunidad decisiva.";
  } else if (badge === "brilliant") {
    extra = " ¡Sacrificio brillante!";
  } else if (badge === "great") {
    extra = " Jugada clave, la única que mantenía la posición.";
  }
  return `${info.label}.${extra}`;
}

async function sendMove(uci, sanHint) {
  appState.selectedSq = null;
  appState.busy = true;
  appState.viewPly = null;
  appState.arrow = null;

  if ((sanHint || "").includes("+")) playSound("check");
  else if ((sanHint || "").includes("x")) playSound("capture");
  else playSound("move");

  document.getElementById("botThought").textContent = "Pensando jugada adaptativa...";
  renderBoard();

  try {
    const res = await fetch("/api/game/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        uci,
        mode: document.getElementById("selMode").value,
        strength: document.getElementById("selStrength").value,
        coach: document.getElementById("chkCoach").checked,
      }),
    });
    const data = await res.json();
    if (data.ok === false) {
      document.getElementById("botThought").textContent = data.error || "No se pudo jugar.";
      return;
    }
    appState.game = data;
    const last = data.history[data.history.length - 1];
    if (last && last.san.includes("+")) playSound("check");
    else if (last && last.san.includes("x")) playSound("capture");
    else playSound("move");

    let thought = data.bot_thought || "";
    if (data.user_badge && ["blunder", "mistake", "miss"].includes(data.user_badge)) {
      playSound("bad");
    }
    if (data.user_badge) {
      thought = `Tu jugada: ${qualityText(data.user_badge, data.user_cp_loss || 0, data.user_best_san)} ` + thought;
    }
    if (data.is_game_over && data.outcome) {
      const mapW = { white: "¡Ganaron las Blancas!", black: "¡Ganaron las Negras!", draw: "Tablas" };
      thought = `Fin de la partida (${data.outcome.result}) · ${mapW[data.outcome.winner] || ""} [${data.outcome.reason}]`;
    }
    document.getElementById("botThought").textContent = thought;
    renderLiveMoves();
    renderPlayerBars();
  } finally {
    appState.busy = false;
    renderBoard();
  }
}

// ---------------- Combate entre dos bots ----------------
const FIGHT_DELAYS = { fast: 250, normal: 700, slow: 1400 };

const FIGHT_REASONS = {
  CHECKMATE: "jaque mate",
  STALEMATE: "ahogado",
  INSUFFICIENT_MATERIAL: "material insuficiente",
  SEVENTYFIVE_MOVES: "regla de las 75 jugadas",
  FIVEFOLD_REPETITION: "repetición quíntuple",
  FIFTY_MOVES: "regla de las 50 jugadas",
  THREEFOLD_REPETITION: "repetición triple",
  RENDICION: "rendición",
  TABLAS_ACORDADAS: "tablas acordadas",
};

function fightReasonText(reason) {
  return FIGHT_REASONS[reason] || String(reason || "fin de la partida").toLowerCase();
}

function populateFightSelects() {
  const wSel = document.getElementById("selFightWhite");
  const bSel = document.getElementById("selFightBlack");
  if (!wSel || !bSel) return;

  const previousWhite = appState.botFight.white || wSel.value || "";
  const previousBlack = appState.botFight.black || bSel.value || "";

  const build = (sel, previous) => {
    sel.innerHTML = "";
    if (!appState.profiles.length) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "Importa perfiles primero";
      sel.appendChild(o);
      return;
    }
    appState.profiles.forEach(pr => {
      const o = document.createElement("option");
      o.value = pr.username;
      const elo = pr.estimated_elo ? ` · ${pr.estimated_elo} ELO` : "";
      const role = pr.is_player ? " (tú)" : "";
      o.textContent = `${pr.username}${role}${elo}`;
      sel.appendChild(o);
    });
    const exists = Array.from(sel.options).some(o => o.value === previous);
    sel.value = exists ? previous : sel.options[0].value;
  };

  build(wSel, previousWhite);
  build(bSel, previousBlack);

  if (wSel.value && bSel.value && wSel.value.toLowerCase() === bSel.value.toLowerCase()) {
    const other = Array.from(bSel.options).find(
      o => o.value && o.value.toLowerCase() !== wSel.value.toLowerCase()
    );
    if (other) bSel.value = other.value;
  }

  appState.botFight.white = wSel.value;
  appState.botFight.black = bSel.value;
}

function stopFightLoop(resetUi) {
  appState.botFight.active = false;
  if (appState.botFight.timer) {
    clearTimeout(appState.botFight.timer);
    appState.botFight.timer = null;
  }
  if (resetUi) {
    const startBtn = document.getElementById("btnFightStart");
    const stopBtn = document.getElementById("btnFightStop");
    if (startBtn) {
      startBtn.disabled = false;
      startBtn.textContent = "Empezar combate";
    }
    if (stopBtn) stopBtn.classList.add("hidden");
  }
}

function cancelFightForNewGame() {
  stopFightLoop(true);
  const status = document.getElementById("fightStatus");
  if (status) status.textContent = "";
}

function applyFightState(data) {
  appState.game = data;
  appState.analysisMode = false;
  appState.viewPly = null;
  appState.selectedSq = null;
  appState.arrow = null;
  appState.busy = false;

  const last = data.last_move || ((data.history || []).slice(-1)[0] || null);
  document.getElementById("botThought").textContent = data.thought || "Combate en marcha.";
  if (last) {
    if ((last.san || "").includes("+")) playSound("check");
    else if ((last.san || "").includes("x")) playSound("capture");
    else playSound("move");
  }
  renderLiveMoves();
  renderPlayerBars();
  renderBoard();
  if (data.is_game_over) finishFight(data);
}

function finishFight(data) {
  stopFightLoop(true);
  const outcome = data.outcome || {};
  const white = data.white_bot || "Bot blancas";
  const black = data.black_bot || "Bot negras";
  let text;
  if (outcome.winner === "draw") {
    text = `Tablas · ${fightReasonText(outcome.reason)}.`;
  } else if (outcome.winner === "white") {
    text = `¡Gana ${white} (blancas) por ${fightReasonText(outcome.reason)}!`;
  } else if (outcome.winner === "black") {
    text = `¡Gana ${black} (negras) por ${fightReasonText(outcome.reason)}!`;
  } else {
    text = "Combate terminado.";
  }
  const status = document.getElementById("fightStatus");
  if (status) status.textContent = text;
  document.getElementById("botThought").textContent = text;
  renderBoard();
}

function scheduleFightStep(delay) {
  if (appState.botFight.timer) clearTimeout(appState.botFight.timer);
  appState.botFight.timer = setTimeout(fightStep, delay);
}

async function fightStep() {
  if (!appState.botFight.active) return;
  try {
    const res = await fetch("/api/botfight/step", { method: "POST" });
    const data = await res.json();
    if (data.ok === false) {
      document.getElementById("fightStatus").textContent = data.error || "El combate se ha detenido.";
      stopFightLoop(true);
      return;
    }
    applyFightState(data);
    if (data.is_game_over) return;
  } catch (e) {
    document.getElementById("fightStatus").textContent = "Error de conexión durante el combate.";
    stopFightLoop(true);
    return;
  }
  const sel = document.getElementById("selFightSpeed");
  const speed = sel ? sel.value : "normal";
  scheduleFightStep(FIGHT_DELAYS[speed] || 700);
}

async function startBotFight() {
  const startBtn = document.getElementById("btnFightStart");
  const stopBtn = document.getElementById("btnFightStop");
  const status = document.getElementById("fightStatus");
  const wSel = document.getElementById("selFightWhite");
  const bSel = document.getElementById("selFightBlack");
  if (!wSel || !bSel || !startBtn) return;

  // Si hay un combate pausado (p. ej. tras recargar la página), se reanuda.
  if (appState.game && appState.game.bot_vs_bot && !appState.game.is_game_over) {
    appState.botFight.active = true;
    startBtn.disabled = true;
    startBtn.textContent = "Combate en marcha…";
    stopBtn.classList.remove("hidden");
    status.textContent = "Combate reanudado.";
    scheduleFightStep(200);
    return;
  }

  const white = wSel.value;
  const black = bSel.value;
  if (!white || !black) {
    status.textContent = "Necesitas al menos dos perfiles. Impórtalos con «Importar Chess.com».";
    return;
  }
  if (white.toLowerCase() === black.toLowerCase()) {
    status.textContent = "Elige dos perfiles distintos, uno para cada color.";
    return;
  }

  appState.botFight.white = white;
  appState.botFight.black = black;
  try {
    localStorage.setItem("cm_fight_white", white);
    localStorage.setItem("cm_fight_black", black);
  } catch (e) { /* sin localStorage */ }

  startBtn.disabled = true;
  startBtn.textContent = "Preparando…";
  status.textContent = `Preparando el combate: ${white} (blancas) contra ${black} (negras)…`;

  try {
    const res = await fetch("/api/botfight/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        white,
        black,
        mode: document.getElementById("selMode").value,
        strength: document.getElementById("selStrength").value,
      }),
    });
    const data = await res.json();
    if (data.ok === false) {
      status.textContent = data.error || "No se pudo empezar el combate.";
      startBtn.disabled = false;
      startBtn.textContent = "Empezar combate";
      return;
    }
    appState.botFight.active = true;
    startBtn.textContent = "Combate en marcha…";
    stopBtn.classList.remove("hidden");
    status.textContent = data.thought || "¡Que gane el mejor!";
    applyFightState(data);
    scheduleFightStep(400);
  } catch (e) {
    status.textContent = "Error de conexión al empezar el combate.";
    startBtn.disabled = false;
    startBtn.textContent = "Empezar combate";
  }
}

async function stopBotFight() {
  stopFightLoop(true);
  const status = document.getElementById("fightStatus");
  status.textContent = "Deteniendo el combate…";
  try {
    const res = await fetch("/api/botfight/stop", { method: "POST" });
    const data = await res.json();
    if (data.ok !== false) {
      applyFightState(data);
      status.textContent = "Combate detenido. Puedes seguir moviendo tú con las blancas.";
    }
  } catch (e) {
    status.textContent = "Combate detenido.";
  }
}

document.getElementById("btnFightStart").onclick = startBotFight;
document.getElementById("btnFightStop").onclick = stopBotFight;
["selFightWhite", "selFightBlack"].forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("change", () => {
    appState.botFight.white = document.getElementById("selFightWhite").value;
    appState.botFight.black = document.getElementById("selFightBlack").value;
    try {
      localStorage.setItem("cm_fight_white", appState.botFight.white);
      localStorage.setItem("cm_fight_black", appState.botFight.black);
    } catch (e) { /* sin localStorage */ }
  });
});

// ---------------- Lista de movimientos en vivo ----------------
function badgePill(badge, cpLoss, bestSan) {
  if (!badge || !BADGES[badge]) return "";
  const info = BADGES[badge];
  const tip = `${info.label}${bestSan ? " · mejor: " + bestSan : ""}`;
  return `<span class="badge-pill ${info.cls}" title="${tip}">${info.sym}</span>`;
}

function renderLiveMoves() {
  const box = document.getElementById("liveMovesList");
  const hist = (appState.game && appState.game.history) || [];
  box.innerHTML = "";
  const activePly = appState.viewPly !== null ? appState.viewPly : hist.length;

  for (let i = 0; i < hist.length; i += 2) {
    const row = document.createElement("div");
    row.className = "move-row";
    const num = Math.floor(i / 2) + 1;
    const wMove = hist[i];
    const bMove = hist[i + 1];

    row.innerHTML = `<span class="move-num">${num}.</span>`;
    [wMove, bMove].forEach(m => {
      const cell = document.createElement("span");
      if (m) {
        cell.className = `move-cell ${activePly === m.ply ? "active" : ""}`;
        cell.innerHTML = `<span>${m.san}</span>${badgePill(m.badge, m.cp_loss, m.best_san)}`;
        cell.title = m.badge ? `${BADGES[m.badge].label}${m.cp_loss ? " · " + m.cp_loss + " cp" : ""}` : m.san;
        cell.onclick = () => {
          appState.viewPly = m.ply;
          renderLiveMoves();
          renderBoard();
        };
      }
      row.appendChild(cell);
    });
    box.appendChild(row);
  }
  box.scrollTop = box.scrollHeight;
}

// ---------------- Perfil ----------------
function styleBar(label, val) {
  return `
    <div class="bar-row">
      <div class="bar-label"><span>${label}</span><strong>${val}/100</strong></div>
      <div class="bar-track"><div class="bar-fill" style="width:${val}%"></div></div>
    </div>`;
}

function openingList(ops) {
  return (ops || []).map(o => `
    <div class="opening-item">
      <span title="${o.name}">${o.name.slice(0, 34)}${o.name.length > 34 ? "…" : ""}</span>
      <strong>${o.winrate}% (${o.games})</strong>
    </div>`).join("") || `<div class="game-meta">Sin datos suficientes</div>`;
}

function renderProfile() {
  const container = document.getElementById("profileContent");
  const p = appState.profile;
  if (!p) {
    container.innerHTML = `<div class="empty-state">Pulsa <strong>Importar Chess.com</strong> para generar tu perfil y entrenar al bot con tus partidas.</div>`;
    return;
  }

  const st = p.style || {};
  const sum = p.summary || {};
  const sf = p.stockfish_stats || {};

  const ratings = p.ratings || {};
  const ratingChips = ["bullet", "blitz", "rapid", "daily"]
    .filter(k => ratings[k] != null)
    .map(k => `<span class="rating-chip">${k}: <strong>${ratings[k]}</strong></span>`)
    .join("");

  container.innerHTML = `
    <div class="stat-card">
      <div class="profile-head">
        ${p.avatar ? `<img class="profile-avatar" src="${p.avatar}" alt="avatar"/>` : `<div class="profile-avatar placeholder">👤</div>`}
        <div>
          <h4>${p.username}</h4>
          <div class="game-meta">${sum.total_games || 0} partidas · ${sum.winrate || 0}% winrate</div>
          <div class="rating-row">${ratingChips}</div>
        </div>
      </div>
      <div class="kpi-grid" style="margin-top:10px;">
        <div class="kpi-box"><div class="kpi-val">${sum.winrate || 0}%</div><div class="kpi-lbl">Winrate</div></div>
        <div class="kpi-box"><div class="kpi-val">${p.estimated_elo || "—"}</div><div class="kpi-lbl">ELO Máx.</div></div>
        <div class="kpi-box"><div class="kpi-val">${sf.avg_accuracy ? sf.avg_accuracy + "%" : "—"}</div><div class="kpi-lbl">Precisión SF</div></div>
      </div>
      <div class="kpi-grid" style="margin-top:8px;">
        <div class="kpi-box"><div class="kpi-val">${sf.avg_acpl != null ? sf.avg_acpl : "—"}</div><div class="kpi-lbl">ACPL</div></div>
        <div class="kpi-box"><div class="kpi-val">${sf.blunders_per_game != null ? sf.blunders_per_game : "—"}</div><div class="kpi-lbl">Errores graves/partida</div></div>
        <div class="kpi-box"><div class="kpi-val">${sf.analyzed_count || 0}</div><div class="kpi-lbl">Analizadas</div></div>
      </div>
    </div>

    <div class="stat-card">
      <h4>Cómo se está adaptando el Bot a ti</h4>
      ${(p.adaptation_rules || []).map(r => `<div class="rule-item">${r}</div>`).join("")}
    </div>

    <div class="stat-card">
      <h4>ADN de tu Estilo de Juego</h4>
      ${styleBar("Agresividad y Ataque", st.aggression || 50)}
      ${styleBar("Actividad Táctica", st.tactical || 50)}
      ${styleBar("Solidez en Apertura", st.opening || 50)}
      ${styleBar("Técnica en Finales", st.endgame || 50)}
      ${styleBar("Gestión del Tiempo", st.time_mgmt || 50)}
    </div>

    <div class="stat-card">
      <h4>Balance Blancas / Negras</h4>
      <div class="split-row">
        <span>⚪ ${sum.white?.w || 0}V · ${sum.white?.d || 0}T · ${sum.white?.l || 0}D</span>
        <span>⚫ ${sum.black?.w || 0}V · ${sum.black?.d || 0}T · ${sum.black?.l || 0}D</span>
      </div>
    </div>

    <div class="stat-card">
      <h4>Tus Puntos Débiles (Aperturas Némesis)</h4>
      ${openingList(p.nemesis_openings)}
    </div>

    <div class="stat-card">
      <h4>Tus Aperturas Favoritas (Blancas)</h4>
      ${openingList(p.openings_white)}
    </div>

    <div class="stat-card">
      <h4>Tus Defensas Favoritas (Negras)</h4>
      ${openingList(p.openings_black)}
    </div>
  `;
}

// ---------------- Perfiles y ficha del rival imitado ----------------
function profileByUsername(username) {
  if (!username) return null;
  const low = username.toLowerCase();
  return appState.profiles.find(p => (p.username || "").toLowerCase() === low) || null;
}

function populateBotProfileSelect() {
  const sel = document.getElementById("selBotProfile");
  if (!sel) return;
  const own = appState.profile ? appState.profile.username : "";
  const ownLow = own.toLowerCase();
  const previous = appState.botProfile || sel.value || "";
  sel.innerHTML = "";

  const optOwn = document.createElement("option");
  optOwn.value = "";
  optOwn.textContent = own ? `Tu perfil (${own})` : "Tu perfil (sin importar)";
  sel.appendChild(optOwn);

  appState.profiles.forEach(pr => {
    if (ownLow && (pr.username || "").toLowerCase() === ownLow) return;
    const opt = document.createElement("option");
    opt.value = pr.username;
    const elo = pr.estimated_elo ? `${pr.estimated_elo} ELO` : "ELO ?";
    const acc = pr.stockfish_stats && pr.stockfish_stats.avg_accuracy
      ? ` · ${pr.stockfish_stats.avg_accuracy}% prec.`
      : "";
    opt.textContent = `${pr.username} · ${elo} · ${pr.total_games || 0} partidas${acc}`;
    sel.appendChild(opt);
  });

  const exists = Array.from(sel.options).some(o => o.value === previous);
  sel.value = exists ? previous : "";
  appState.botProfile = sel.value;
}

function populateSpySelect() {
  const sel = document.getElementById("selSpyProfile");
  if (!sel) return;
  const previous = appState.spyUsername || "";
  sel.innerHTML = "";
  if (!appState.profiles.length) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "Sin perfiles importados";
    sel.appendChild(o);
    return;
  }
  appState.profiles.forEach(pr => {
    const o = document.createElement("option");
    o.value = pr.username;
    const role = pr.is_player ? " · tú" : " · rival";
    o.textContent = `${pr.username}${role} (${pr.total_games || 0} partidas)`;
    sel.appendChild(o);
  });
  const fallback = appState.botProfile || (appState.profile ? appState.profile.username : "");
  const target = Array.from(sel.options).some(o => o.value === previous)
    ? previous
    : (Array.from(sel.options).some(o => o.value === fallback) ? fallback : sel.options[0].value);
  sel.value = target;
}

async function loadProfiles(preferredSpy) {
  try {
    const res = await fetch("/api/profiles");
    const data = await res.json();
    if (!data.ok) return;
    appState.profiles = data.profiles || [];
  } catch (e) {
    return;
  }
  populateBotProfileSelect();
  populateSpySelect();
  populateFightSelects();
  if (preferredSpy) {
    const sel = document.getElementById("selSpyProfile");
    if (sel) sel.value = preferredSpy;
    await loadSpyProfile(preferredSpy);
  }
}

async function loadSpyProfile(username) {
  const box = document.getElementById("spyProfileContent");
  if (!box) return;
  const target = (username || "").trim();
  if (!target) {
    appState.spyUsername = "";
    appState.spyProfile = null;
    box.innerHTML = `<div class="empty-state">Importa el perfil de un rival (casilla «guardar como perfil de bot») para ver aquí su ficha completa.</div>`;
    return;
  }
  box.innerHTML = `<div class="empty-state">Cargando ficha de ${target}…</div>`;
  try {
    const res = await fetch(`/api/profile/${encodeURIComponent(target)}`);
    const data = await res.json();
    if (!data.ok) {
      box.innerHTML = `<div class="empty-state">${data.error || "No se pudo cargar la ficha."}</div>`;
      return;
    }
    appState.spyProfile = data.profile;
    appState.spyUsername = data.profile.username;
    const sel = document.getElementById("selSpyProfile");
    if (sel) sel.value = appState.spyUsername;
    renderSpyProfile(data.profile);
  } catch (e) {
    box.innerHTML = `<div class="empty-state">Error de conexión al cargar la ficha.</div>`;
  }
}

function renderSpyProfile(p) {
  const box = document.getElementById("spyProfileContent");
  if (!box || !p) return;
  const st = p.style || {};
  const sum = p.summary || {};
  const sf = p.stockfish_stats || {};
  const deep = p.deep_stats || {};
  const ratings = p.ratings || {};

  const ratingChips = ["bullet", "blitz", "rapid", "daily"]
    .filter(k => ratings[k] != null)
    .map(k => `<span class="rating-chip">${k}: <strong>${ratings[k]}</strong></span>`)
    .join("") || `<span class="game-meta">Sin ratings públicos</span>`;

  const firstChips = (arr) => (arr || []).length
    ? `<div class="chip-wrap">${arr.map(x =>
        `<span class="dna-chip">${x.san} <strong>${x.count}</strong> · ${x.pct}%</span>`
      ).join("")}</div>`
    : `<div class="spy-empty">Sin datos</div>`;

  const pieceBars = (deep.piece_usage || []).length
    ? deep.piece_usage.map(u => `
        <div class="piece-row">
          <span>${u.piece}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, u.pct)}%"></div></div>
          <strong>${u.pct}%</strong>
        </div>`).join("")
    : `<div class="spy-empty">Sin datos de piezas</div>`;

  const phase = deep.phase_results || {};
  const phaseRows = [
    ["Apertura (≤20 jug.)", phase.opening],
    ["Medio juego (21-50)", phase.middlegame],
    ["Finales (50+)", phase.endgame],
  ].map(([label, ph]) => {
    if (!ph || !ph.games) {
      return `<div class="phase-row"><span>${label}</span><span class="phase-wl">Sin partidas</span></div>`;
    }
    return `<div class="phase-row"><span>${label}</span><span>${ph.w}V · ${ph.d}T · ${ph.l}D</span><strong>${ph.winrate}%</strong></div>`;
  }).join("");

  const cast = deep.castling || {};
  const manias = [
    cast.rate != null ? `Enroca en el ${cast.rate}% de sus partidas` : null,
    cast.short ? `Enroque corto: ${cast.short}` : null,
    cast.long ? `Enroque largo: ${cast.long}` : null,
    deep.capture_rate != null ? `Captura en el ${deep.capture_rate}% de sus jugadas` : null,
    deep.check_rate != null ? `Da jaque en el ${deep.check_rate}%` : null,
    deep.early_queen_trade_rate != null ? `Cambia damas pronto en el ${deep.early_queen_trade_rate}%` : null,
    deep.short_losses != null ? `${deep.short_losses} derrotas en 20 jugadas o menos` : null,
    deep.timeouts ? `${deep.timeouts} derrotas por tiempo` : null,
    deep.promotions ? `${deep.promotions} coronaciones` : null,
    deep.avg_game_length ? `Duración media: ${deep.avg_game_length} jugadas` : null,
  ].filter(Boolean).map(t => `<span class="dna-chip">${t}</span>`).join("");

  const topMoves = (deep.top_moves || [])
    .map(m => `<span class="dna-chip">${m.san} <strong>${m.count}</strong></span>`)
    .join("");

  box.innerHTML = `
    <div class="spy-identity">
      ${p.avatar
        ? `<img class="spy-avatar" src="${p.avatar}" alt="avatar de ${p.username}" />`
        : `<div class="spy-avatar placeholder">👤</div>`}
      <div>
        <div class="spy-name">${p.username}${p.is_player ? ' <span class="rating-chip">tu perfil</span>' : ""}</div>
        <div class="game-meta">${sum.total_games || p.games_count || 0} partidas · ${sum.winrate || 0}% winrate · ELO est. ${p.estimated_elo || "?"}</div>
        <div class="rating-row">${ratingChips}</div>
        ${p.url ? `<a class="spy-link" href="${p.url}" target="_blank" rel="noopener">Ver en Chess.com ↗</a>` : ""}
      </div>
    </div>

    <div class="spy-section">
      <h5>Resultados y precisión</h5>
      <div class="spy-kpi">
        <div class="kpi-box"><div class="kpi-val">${sum.wins || 0}</div><div class="kpi-lbl">Victorias</div></div>
        <div class="kpi-box"><div class="kpi-val">${sum.draws || 0}</div><div class="kpi-lbl">Tablas</div></div>
        <div class="kpi-box"><div class="kpi-val">${sum.losses || 0}</div><div class="kpi-lbl">Derrotas</div></div>
        <div class="kpi-box"><div class="kpi-val">${sum.avg_moves || "—"}</div><div class="kpi-lbl">Jugadas/partida</div></div>
      </div>
      <div class="spy-kpi" style="margin-top:5px;">
        <div class="kpi-box"><div class="kpi-val">${sf.avg_accuracy ? sf.avg_accuracy + "%" : "—"}</div><div class="kpi-lbl">Precisión SF</div></div>
        <div class="kpi-box"><div class="kpi-val">${sf.avg_acpl != null ? sf.avg_acpl : "—"}</div><div class="kpi-lbl">ACPL</div></div>
        <div class="kpi-box"><div class="kpi-val">${sf.blunders_per_game != null ? sf.blunders_per_game : "—"}</div><div class="kpi-lbl">Errores graves</div></div>
        <div class="kpi-box"><div class="kpi-val">${p.analyzed_count || 0}/${p.games_count || sum.total_games || 0}</div><div class="kpi-lbl">Analizadas</div></div>
      </div>
      <div class="split-row" style="margin-top:6px;">
        <span>⚪ ${sum.white?.w || 0}V · ${sum.white?.d || 0}T · ${sum.white?.l || 0}D</span>
        <span>⚫ ${sum.black?.w || 0}V · ${sum.black?.d || 0}T · ${sum.black?.l || 0}D</span>
      </div>
    </div>

    <div class="spy-section">
      <h5>ADN de su estilo</h5>
      ${styleBar("Agresividad y Ataque", st.aggression || 50)}
      ${styleBar("Actividad Táctica", st.tactical || 50)}
      ${styleBar("Solidez en Apertura", st.opening || 50)}
      ${styleBar("Técnica en Finales", st.endgame || 50)}
      ${styleBar("Gestión del Tiempo", st.time_mgmt || 50)}
    </div>

    <div class="spy-section">
      <h5>Primera jugada favorita</h5>
      <div class="game-meta">Con blancas</div>
      ${firstChips(deep.first_moves_white)}
      <div class="game-meta" style="margin-top:5px;">Con negras</div>
      ${firstChips(deep.first_moves_black)}
    </div>

    <div class="spy-section">
      <h5>Piezas que más mueve</h5>
      ${pieceBars}
    </div>

    <div class="spy-section">
      <h5>Rendimiento por fase</h5>
      ${phaseRows}
    </div>

    <div class="spy-section">
      <h5>Manías y costumbres</h5>
      <div class="chip-wrap">${manias || `<span class="spy-empty">Sin datos</span>`}</div>
      <div class="game-meta" style="margin-top:6px;">Jugadas más repetidas</div>
      <div class="chip-wrap">${topMoves || `<span class="spy-empty">Sin datos</span>`}</div>
    </div>

    <div class="spy-section">
      <h5>Sus aperturas con blancas</h5>
      ${openingList(p.openings_white)}
    </div>

    <div class="spy-section">
      <h5>Sus defensas con negras</h5>
      ${openingList(p.openings_black)}
    </div>

    <div class="spy-section">
      <h5>Sus puntos débiles</h5>
      ${openingList(p.nemesis_openings)}
    </div>

    <div class="spy-section">
      <h5>Lo que el bot ha aprendido de ${p.username}</h5>
      <div class="spy-kpi">
        <div class="kpi-box"><div class="kpi-val">${p.learned_positions || 0}</div><div class="kpi-lbl">Posiciones</div></div>
        <div class="kpi-box"><div class="kpi-val">${p.learned_replies || 0}</div><div class="kpi-lbl">Jugadas guardadas</div></div>
        <div class="kpi-box"><div class="kpi-val">${p.opponent_positions || 0}</div><div class="kpi-lbl">Posiciones rivales</div></div>
        <div class="kpi-box"><div class="kpi-val">${deep.games || 0}</div><div class="kpi-lbl">PGN leídos</div></div>
      </div>
    </div>
  `;
}

// ---------------- Historial de partidas ----------------
function filteredGames() {
  const p = appState.profile;
  if (!p || !p.games) return [];
  const fr = document.getElementById("selFilterResult").value;
  const fc = document.getElementById("selFilterColor").value;
  const ft = document.getElementById("selFilterTime").value;
  return p.games.filter(g => {
    if (fr !== "all" && g.outcome !== fr) return false;
    if (fc !== "all" && g.player_color !== fc) return false;
    if (ft !== "all" && g.time_class !== ft) return false;
    return true;
  });
}

function renderGamesHistory() {
  const list = document.getElementById("gamesHistoryList");
  const p = appState.profile;
  const countEl = document.getElementById("historyCount");
  if (!p || !p.games || p.games.length === 0) {
    list.innerHTML = `<div class="empty-state">No hay partidas importadas todavía.</div>`;
    if (countEl) countEl.textContent = "";
    updateBulkPanel();
    return;
  }

  const games = filteredGames();
  const analyzedCount = p.games.filter(g => g.analyzed).length;
  if (countEl) countEl.textContent = `${games.length} de ${p.games.length} · ${analyzedCount} analizadas`;
  list.innerHTML = "";
  if (!games.length) {
    list.innerHTML = `<div class="empty-state">Ninguna partida coincide con el filtro.</div>`;
    updateBulkPanel();
    return;
  }

  games.forEach(g => {
    const card = document.createElement("div");
    card.className = "game-card";
    const resMap = { w: ["Victoria", "res-w"], l: ["Derrota", "res-l"], d: ["Tablas", "res-d"] };
    const [resLabel, resCls] = resMap[g.outcome] || ["*", "res-d"];
    const accTag = g.analyzed ? ` · 🎯 ${g.accuracy}% precisión` : " · sin analizar";

    card.innerHTML = `
      <div class="game-card-top">
        <span>vs ${g.opponent || "?"} (${g.opponent_rating || "?"})</span>
        <span class="res-pill ${resCls}">${resLabel}</span>
      </div>
      <div class="game-meta">
        ${g.player_color === "white" ? "⚪ Blancas" : "⚫ Negras"} · ${g.time_class} · ${g.moves} jug.${accTag}
      </div>
      <div class="game-meta">${g.opening}</div>
    `;
    const btn = document.createElement("button");
    btn.className = "btn-small-accent";
    btn.textContent = g.analyzed ? "Volver a analizar" : "Analizar con Stockfish";
    btn.onclick = () => startAnalysis(g.pgn, g.id, btn);
    card.appendChild(btn);
    list.appendChild(card);
  });
  updateBulkPanel();
}

// ---------------- Análisis masivo del historial ----------------
function bulkSpeed() {
  const el = document.getElementById("selBulkSpeed");
  return el ? parseFloat(el.value) : 0.05;
}

function formatDuration(secs) {
  const minutes = Math.round(secs / 60);
  if (minutes < 1) return "menos de 1 min";
  if (minutes === 1) return "≈ 1 min";
  return `≈ ${minutes} min`;
}

function updateBulkPanel() {
  const btn = document.getElementById("btnAnalyzeAll");
  const hint = document.getElementById("bulkHint");
  if (!btn || !hint) return;
  const p = appState.profile;
  btn.disabled = !!appState.bulkJobId;
  if (!p || !p.games || !p.games.length) {
    btn.textContent = "Analizar todas";
    hint.textContent = "Importa tus partidas de Chess.com para analizarlas todas de golpe.";
    return;
  }
  const onlyPendingEl = document.getElementById("chkOnlyPending");
  const onlyPending = onlyPendingEl ? onlyPendingEl.checked : true;
  const pending = p.games.filter(g => !g.analyzed).length;
  const analyzed = p.games.length - pending;
  const target = onlyPending ? pending : p.games.length;

  if (onlyPending && pending > 0) btn.textContent = `Analizar ${pending} pendientes`;
  else if (pending === 0) btn.textContent = "Repasar todas";
  else btn.textContent = `Analizar las ${p.games.length}`;

  const avgMoves = p.games.reduce((a, g) => a + (g.moves || 30), 0) / p.games.length;
  const secs = target * (avgMoves * 2 * 2 * bulkSpeed() + 0.4);
  let text = `${analyzed} de ${p.games.length} analizadas`;
  if (target > 0) text += ` · ${target} por analizar · duración estimada ${formatDuration(secs)}`;
  else text += " · todo al día";
  hint.textContent = text;
}

function setBulkProgress(pct, text) {
  const wrap = document.getElementById("bulkProgressWrap");
  const bar = document.getElementById("bulkProgress");
  const lbl = document.getElementById("bulkProgressText");
  if (!wrap || !bar || !lbl) return;
  wrap.classList.remove("hidden");
  if (pct != null) bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (text != null) lbl.textContent = text;
}

function mergeBulkResults(data) {
  const p = appState.profile;
  if (!p || !p.games) return false;
  const target = (data.username || appState.bulkUsername || "").toLowerCase();
  if (target && (p.username || "").toLowerCase() !== target) return false;
  let changed = false;
  p.games.forEach(g => {
    const r = data.results && data.results[String(g.id)];
    if (r && (!g.analyzed || g.accuracy !== r.accuracy)) {
      Object.assign(g, r);
      changed = true;
    }
  });
  if (data.stats) p.stockfish_stats = data.stats;
  return changed;
}

async function startBulkAnalysis(username) {
  const targetUsername = username || (appState.profile ? appState.profile.username : "");
  if (!targetUsername) {
    alert("Importa primero un perfil de Chess.com.");
    return;
  }
  if (appState.bulkJobId) return;

  switchTab("history");
  appState.bulkUsername = targetUsername;
  setBulkProgress(0, `Preparando el análisis de ${targetUsername}…`);
  document.getElementById("btnAnalyzeAll").disabled = true;

  try {
    const res = await fetch("/api/analyze/bulk_start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: targetUsername,
        time_per_move: bulkSpeed(),
        only_pending: document.getElementById("chkOnlyPending").checked,
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      setBulkProgress(0, data.error || "No se pudo iniciar el análisis.");
      document.getElementById("btnAnalyzeAll").disabled = false;
      return;
    }
    appState.bulkJobId = data.job_id;
    try { localStorage.setItem("cm_bulk_job", data.job_id); } catch (e) { /* sin localStorage */ }
    document.getElementById("botThought").textContent =
      "Analizando todas tus partidas en segundo plano. Puedes seguir usando la app.";
    pollBulk(data.job_id);
  } catch (e) {
    setBulkProgress(0, "Error de conexión con el servidor.");
    document.getElementById("btnAnalyzeAll").disabled = false;
  }
}

function pollBulk(jobId, retries = 0) {
  clearTimeout(appState.bulkTimer);
  appState.bulkTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/analyze/bulk_status/${jobId}`);
      const data = await res.json();
      if (!data.ok) {
        finishBulk(data.error || "Trabajo de análisis no encontrado.");
        return;
      }
      if (data.results && mergeBulkResults(data)) {
        const listEl = document.getElementById("gamesHistoryList");
        const y = listEl.scrollTop;
        renderGamesHistory();
        listEl.scrollTop = y;
        renderProfile();
      }
      if (data.state === "running") {
        let text = data.message || "Analizando…";
        if (data.current_total) {
          text += ` · jugada ${data.current_move || 0}/${data.current_total}`;
        }
        if (data.total) text += ` · ${data.done || 0}/${data.total} partidas`;
        setBulkProgress(data.progress || 0, text);
        pollBulk(jobId);
        return;
      }
      if (data.state === "error") {
        finishBulk(data.error || "Error durante el análisis.");
        return;
      }
      finishBulk(data.message || "Análisis completado.");
    } catch (e) {
      if (retries < 3) {
        appState.bulkTimer = setTimeout(() => pollBulk(jobId, retries + 1), 2000);
      } else {
        finishBulk("Se perdió la conexión con el servidor. Vuelve a lanzar el análisis.");
      }
    }
  }, 1000);
}

function finishBulk(message) {
  clearTimeout(appState.bulkTimer);
  setBulkProgress(100, message);
  const analyzedUser = appState.bulkUsername;
  appState.bulkJobId = null;
  appState.bulkUsername = "";
  try { localStorage.removeItem("cm_bulk_job"); } catch (e) { /* sin localStorage */ }
  const btn = document.getElementById("btnAnalyzeAll");
  if (btn) btn.disabled = false;
  renderGamesHistory();
  renderProfile();
  const ownUser = appState.profile ? appState.profile.username : "";
  if (analyzedUser && ownUser && analyzedUser.toLowerCase() !== ownUser.toLowerCase()) {
    loadProfiles(analyzedUser);
  }
  document.getElementById("botThought").textContent =
    `${message} El perfil y el historial ya están actualizados.`;
  setTimeout(() => {
    const wrap = document.getElementById("bulkProgressWrap");
    if (wrap && !appState.bulkJobId) wrap.classList.add("hidden");
  }, 5000);
}

async function resumeBulkJob() {
  let jobId = null;
  try { jobId = localStorage.getItem("cm_bulk_job"); } catch (e) { return; }
  if (!jobId) return;
  try {
    const res = await fetch(`/api/analyze/bulk_status/${jobId}`);
    const data = await res.json();
    if (!data.ok || data.state !== "running") {
      try { localStorage.removeItem("cm_bulk_job"); } catch (e) { /* nada */ }
      return;
    }
    appState.bulkJobId = jobId;
    appState.bulkUsername = data.username || "";
    switchTab("history");
    setBulkProgress(data.progress || 0, data.message || "Reanudando análisis…");
    pollBulk(jobId);
  } catch (e) {
    /* el servidor aún no responde: se reintentará al recargar */
  }
}

// ---------------- Análisis ----------------
function setProgress(visible, pct, text) {
  const wrap = document.getElementById("analysisProgressWrap");
  const bar = document.getElementById("analysisProgress");
  const lbl = document.getElementById("analysisProgressText");
  wrap.classList.toggle("hidden", !visible);
  if (pct != null) bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (text != null) lbl.textContent = text;
}

async function startAnalysis(pgn, gameId = null, btnEl = null) {
  if (!pgn || !pgn.trim()) {
    alert("No hay PGN que analizar. Juega algunas jugadas o carga un PGN.");
    return;
  }
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Analizando…";
  }
  switchTab("analysis");
  setProgress(true, 0, "Iniciando Stockfish…");
  document.getElementById("botThought").textContent = "Stockfish está revisando la partida jugada a jugada…";

  try {
    const res = await fetch("/api/analyze/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pgn,
        game_id: gameId,
        username: appState.profile ? appState.profile.username : "",
        time_per_move: parseFloat(document.getElementById("selAnalysisSpeed").value),
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      setProgress(false);
      document.getElementById("botThought").textContent = data.error || "No se pudo analizar.";
      alert(data.error || "No se pudo analizar la partida.");
      return;
    }
    appState.analysisJobId = data.job_id;
    pollAnalysis(data.job_id);
  } catch (e) {
    setProgress(false);
    document.getElementById("botThought").textContent = "Error de conexión con el servidor.";
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = "Analizar con Stockfish";
    }
  }
}

function pollAnalysis(jobId) {
  clearTimeout(appState.pollTimer);
  appState.pollTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/analyze/status/${jobId}`);
      const data = await res.json();
      if (!data.ok) {
        setProgress(false);
        document.getElementById("botThought").textContent = data.error || "Análisis perdido.";
        return;
      }
      if (data.state === "running") {
        setProgress(true, data.progress, `Analizando jugada ${data.done} de ${data.total || "…"} (${data.progress}%)`);
        pollAnalysis(jobId);
        return;
      }
      if (data.state === "error") {
        setProgress(false);
        document.getElementById("botThought").textContent = data.error || "Error de análisis.";
        alert(data.error || "Error de análisis.");
        return;
      }
      setProgress(true, 100, "Análisis completado");
      setTimeout(() => setProgress(false), 1200);
      showAnalysis(data.result);
    } catch (e) {
      setProgress(false);
      document.getElementById("botThought").textContent = "Error consultando el análisis.";
    }
  }, 350);
}

function showAnalysis(result) {
  if (!result) return;
  appState.analysis = result;
  appState.analysisMode = true;
  appState.analysisPly = result.moves.length;
  appState.viewPly = null;

  if (result.profile) {
    appState.profile = result.profile;
    renderProfile();
    renderGamesHistory();
  }

  switchTab("analysis");
  renderAnalysisSummary(result);
  drawEvalGraph(result.moves);
  renderAnalysisMoves();
  renderBoard();

  document.getElementById("botThought").textContent =
    `Análisis completado · ⚪ ${result.white_accuracy}% / ⚫ ${result.black_accuracy}% de precisión. ` +
    `Se actualizó tu perfil con datos reales.`;
}

function renderAnalysisSummary(result) {
  const sumBox = document.getElementById("analysisSummaryBox");
  sumBox.classList.remove("hidden");
  sumBox.innerHTML = `
    <div class="accuracy-row">
      <div class="acc-card white-side">
        <span class="acc-side">⚪ ${result.white_player}</span>
        <strong>${result.white_accuracy}%</strong>
        <small>ACPL ${result.white_acpl} · ${result.white_best_moves} mejores</small>
      </div>
      <div class="acc-card black-side">
        <span class="acc-side">⚫ ${result.black_player}</span>
        <strong>${result.black_accuracy}%</strong>
        <small>ACPL ${result.black_acpl} · ${result.black_best_moves} mejores</small>
      </div>
    </div>
    <div class="game-meta" style="margin-top:6px;">
      Resultado: <strong>${result.result}</strong> · ${result.opening || ""}
    </div>
  `;

  const box = document.getElementById("countsTableBox");
  box.classList.remove("hidden");
  const rows = BADGE_ORDER.map(key => {
    const info = BADGES[key];
    const w = result.white_counts?.[key] || 0;
    const b = result.black_counts?.[key] || 0;
    if (w === 0 && b === 0) return "";
    return `<tr>
      <td><span class="badge-pill ${info.cls}">${info.sym}</span> ${info.label}</td>
      <td>${w}</td><td>${b}</td>
    </tr>`;
  }).join("");
  box.innerHTML = `<table class="quality-table">
    <thead><tr><th>Calidad</th><th>⚪</th><th>⚫</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderAnalysisMoves() {
  const box = document.getElementById("reviewMovesBox");
  box.classList.remove("hidden");
  document.getElementById("reviewControls").classList.remove("hidden");
  box.innerHTML = "";
  if (!appState.analysis) return;

  const moves = appState.analysis.moves;
  for (let i = 0; i < moves.length; i += 2) {
    const row = document.createElement("div");
    row.className = "move-row";
    row.innerHTML = `<span class="move-num">${Math.floor(i / 2) + 1}.</span>`;

    [moves[i], moves[i + 1]].forEach(m => {
      const cell = document.createElement("span");
      if (m) {
        const info = BADGES[m.badge] || { sym: "", cls: "" };
        cell.className = `move-cell ${appState.analysisPly === m.ply ? "active" : ""}`;
        cell.innerHTML = `<span>${m.san}</span><span class="badge-pill ${info.cls}">${info.sym}</span>`;
        cell.title = `${info.label} · pérdida ${m.cp_loss} cp · mejor era ${m.best_san} (${formatEval(m.eval_cp)})`;
        cell.onclick = () => {
          appState.analysisPly = m.ply;
          renderAnalysisMoves();
          renderBoard();
          document.getElementById("botThought").textContent =
            `Jugada ${m.san}: ${qualityText(m.badge, m.cp_loss, m.best_san)}`;
        };
      }
      row.appendChild(cell);
    });
    box.appendChild(row);
  }
  const active = box.querySelector(".move-cell.active");
  if (active) active.scrollIntoView({ block: "nearest" });
}

function drawEvalGraph(moves) {
  const wrap = document.getElementById("evalGraphWrap");
  wrap.classList.remove("hidden");
  const canvas = document.getElementById("evalGraphCanvas");
  const width = Math.max(260, wrap.clientWidth - 12);
  canvas.width = width;
  canvas.height = 80;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.fillStyle = "#403d39";
  ctx.fillRect(0, 0, w, h);

  if (!moves || !moves.length) return;
  const n = moves.length;
  const xFor = (idx) => (idx / Math.max(1, n - 1)) * w;
  const yFor = (cp) => {
    const clamped = Math.max(-800, Math.min(800, cp));
    return h / 2 - (clamped / 800) * (h / 2 - 3);
  };

  // Área blanca (por encima de la línea central)
  ctx.fillStyle = "#eeeed2";
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  moves.forEach((m, idx) => ctx.lineTo(xFor(idx), yFor(m.eval_cp)));
  ctx.lineTo(w, h / 2);
  ctx.closePath();
  ctx.fill();

  // Línea
  ctx.strokeStyle = "#81b64c";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, yFor(moves[0].eval_cp));
  moves.forEach((m, idx) => ctx.lineTo(xFor(idx), yFor(m.eval_cp)));
  ctx.stroke();

  // Marcadores de error
  moves.forEach((m, idx) => {
    if (!["blunder", "mistake", "inaccuracy", "brilliant", "miss"].includes(m.badge)) return;
    const colors = {
      blunder: "#ca3431", mistake: "#e58f2a", inaccuracy: "#f7c045",
      brilliant: "#26c2a3", miss: "#ff7769",
    };
    ctx.fillStyle = colors[m.badge] || "#fff";
    ctx.beginPath();
    ctx.arc(xFor(idx), yFor(m.eval_cp), 2.6, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.strokeStyle = "rgba(255,255,255,0.25)";
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  // Marcador de la jugada actual
  if (appState.analysisPly > 0) {
    const idx = Math.min(appState.analysisPly - 1, n - 1);
    ctx.strokeStyle = "#95cc5c";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xFor(idx), 0);
    ctx.lineTo(xFor(idx), h);
    ctx.stroke();
  }

  canvas.onclick = (ev) => {
    const rect = canvas.getBoundingClientRect();
    const x = (ev.clientX - rect.left) / rect.width;
    const ply = Math.max(1, Math.min(n, Math.round(x * (n - 1)) + 1));
    appState.analysisPly = ply;
    renderAnalysisMoves();
    renderBoard();
  };
}

// ---------------- Navegación de pestañas ----------------
function switchTab(tabName) {
  document.querySelectorAll(".rail-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === `tab-${tabName}`));
}

// ---------------- Configuración / Ajustes ----------------
function applyTheme() {
  const theme = botCfg().board_theme || "green";
  document.getElementById("chessboard").className = `chessboard theme-${theme}`;
}

function syncToggles() {
  appState.showBadges = !!botCfg().show_badges;
  appState.showArrows = !!botCfg().show_arrows;
  appState.sound = !!botCfg().sound;
  const map = [
    ["chkShowBadges", "show_badges"],
    ["chkShowArrows", "show_arrows"],
    ["chkSoundSetting", "sound"],
    ["chkBadges", "show_badges"],
    ["chkArrows", "show_arrows"],
    ["chkSound", "sound"],
  ];
  map.forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.checked = !!botCfg()[key];
  });
  const coach = document.getElementById("chkCoach");
  if (coach) coach.checked = botCfg().coach !== false;
}

function setSlider(id, labelId, value, formatter) {
  const input = document.getElementById(id);
  const label = document.getElementById(labelId);
  if (!input) return;
  input.value = value;
  if (label) label.textContent = formatter ? formatter(value) : value;
}

function fillSettingsForm() {
  const bot = botCfg();
  document.getElementById("inpBotName").value = bot.name || "ChessMirror Bot";
  document.getElementById("inpThreads").value = bot.threads || 0;
  document.getElementById("inpHash").value = bot.hash_mb || 0;
  setSlider("rngThink", "lblThink", bot.think_time ?? 0.4, v => Number(v).toFixed(2));
  setSlider("rngSkill", "lblSkill", bot.skill_level ?? 20);
  document.getElementById("chkEloLimit").checked = !!bot.use_elo_limit;
  setSlider("rngElo", "lblElo", bot.elo_limit ?? 1800);
  setSlider("rngCpDrop", "lblCpDrop", bot.max_cp_drop ?? 0);
  setSlider("rngRandom", "lblRandom", bot.randomness ?? 6);
  setSlider("rngMultipv", "lblMultipv", bot.multipv ?? 5);
  setSlider("rngMirror", "lblMirror", bot.mirror_chance ?? 35);
  setSlider("rngCounter", "lblCounter", bot.counter_chance ?? 45);
  document.getElementById("chkComplicate").checked = bot.complicate !== false;
  document.getElementById("chkSimplify").checked = bot.simplify !== false;
  document.getElementById("chkProphylaxis").checked = bot.prophylaxis !== false;
  document.getElementById("chkVariety").checked = bot.openings_variety !== false;
  document.getElementById("selTheme").value = bot.board_theme || "green";
  const pathEl = document.getElementById("inpSfPath");
  if (!pathEl.value) pathEl.value = appState.stockfishPath || "";
}

function readSettingsForm() {
  return {
    name: document.getElementById("inpBotName").value.trim() || "ChessMirror Bot",
    threads: parseInt(document.getElementById("inpThreads").value || "0", 10),
    hash_mb: parseInt(document.getElementById("inpHash").value || "0", 10),
    think_time: parseFloat(document.getElementById("rngThink").value),
    skill_level: parseInt(document.getElementById("rngSkill").value, 10),
    use_elo_limit: document.getElementById("chkEloLimit").checked,
    elo_limit: parseInt(document.getElementById("rngElo").value, 10),
    max_cp_drop: parseInt(document.getElementById("rngCpDrop").value, 10),
    randomness: parseInt(document.getElementById("rngRandom").value, 10),
    multipv: parseInt(document.getElementById("rngMultipv").value, 10),
    mirror_chance: parseInt(document.getElementById("rngMirror").value, 10),
    counter_chance: parseInt(document.getElementById("rngCounter").value, 10),
    complicate: document.getElementById("chkComplicate").checked,
    simplify: document.getElementById("chkSimplify").checked,
    prophylaxis: document.getElementById("chkProphylaxis").checked,
    openings_variety: document.getElementById("chkVariety").checked,
    show_badges: document.getElementById("chkShowBadges").checked,
    show_arrows: document.getElementById("chkShowArrows").checked,
    sound: document.getElementById("chkSoundSetting").checked,
    board_theme: document.getElementById("selTheme").value,
  };
}

const PRESETS = {
  suave: {
    think_time: 0.15, skill_level: 4, use_elo_limit: true, elo_limit: 1320,
    randomness: 18, max_cp_drop: 180, mirror_chance: 20, counter_chance: 25,
    complicate: false, simplify: true, prophylaxis: true, multipv: 4,
  },
  equilibrado: {
    think_time: 0.4, skill_level: 12, use_elo_limit: false,
    randomness: 8, max_cp_drop: 0, mirror_chance: 35, counter_chance: 45,
    complicate: true, simplify: true, prophylaxis: true, multipv: 5,
  },
  agresivo: {
    think_time: 0.5, skill_level: 20, use_elo_limit: false,
    randomness: 12, max_cp_drop: 60, mirror_chance: 15, counter_chance: 70,
    complicate: true, simplify: false, prophylaxis: false, multipv: 6,
  },
  implacable: {
    think_time: 1.2, skill_level: 20, use_elo_limit: false,
    randomness: 0, max_cp_drop: 10, mirror_chance: 0, counter_chance: 0,
    complicate: false, simplify: false, prophylaxis: false, multipv: 3,
  },
  espejo: {
    think_time: 0.35, skill_level: 18, use_elo_limit: false,
    randomness: 4, max_cp_drop: 80, mirror_chance: 100, counter_chance: 0,
    complicate: false, simplify: false, prophylaxis: false, multipv: 5,
  },
};

function applyPreset(name) {
  const preset = PRESETS[name];
  if (!preset) return;
  const current = readSettingsForm();
  const merged = { ...current, ...preset };
  // volcar en el formulario
  setSlider("rngThink", "lblThink", merged.think_time, v => Number(v).toFixed(2));
  setSlider("rngSkill", "lblSkill", merged.skill_level);
  document.getElementById("chkEloLimit").checked = !!merged.use_elo_limit;
  setSlider("rngElo", "lblElo", merged.elo_limit);
  setSlider("rngCpDrop", "lblCpDrop", merged.max_cp_drop);
  setSlider("rngRandom", "lblRandom", merged.randomness);
  setSlider("rngMultipv", "lblMultipv", merged.multipv);
  setSlider("rngMirror", "lblMirror", merged.mirror_chance);
  setSlider("rngCounter", "lblCounter", merged.counter_chance);
  document.getElementById("chkComplicate").checked = !!merged.complicate;
  document.getElementById("chkSimplify").checked = !!merged.simplify;
  document.getElementById("chkProphylaxis").checked = !!merged.prophylaxis;
}

async function saveSettings() {
  const err = document.getElementById("settingsError");
  err.classList.add("hidden");
  try {
    const res = await fetch("/api/config/bot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(readSettingsForm()),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "No se pudo guardar.");
    appState.config.bot = data.bot;
    syncToggles();
    applyTheme();
    renderPlayerBars();
    renderBoard();
    document.getElementById("settingsModal").classList.add("hidden");
    document.getElementById("botThought").textContent =
      `Ajustes guardados: ${data.bot.name} · Skill ${data.bot.skill_level}/20 · ${data.bot.think_time}s por jugada.`;
  } catch (e) {
    err.textContent = String(e.message || e);
    err.classList.remove("hidden");
  }
}

async function saveStockfishPath() {
  const path = document.getElementById("inpSfPath").value.trim();
  const err = document.getElementById("sfError");
  err.classList.add("hidden");
  const res = await fetch("/api/config/stockfish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  const data = await res.json();
  if (!data.ok) {
    err.textContent = data.error;
    err.classList.remove("hidden");
    return;
  }
  appState.stockfishPath = data.stockfish_path;
  updateSfIndicator(true, data.stockfish_path, "");
  document.getElementById("botThought").textContent = "Stockfish conectado correctamente.";
}

// ---------------- Utilidades UI ----------------
function updateSfIndicator(ok, path, name) {
  const dot = document.getElementById("sfDot");
  const txt = document.getElementById("sfStatusText");
  dot.className = `status-dot ${ok ? "on" : "off"}`;
  txt.textContent = ok ? "Stockfish OK" : "Config. Stockfish";
  if (path) {
    appState.stockfishPath = path;
    const inp = document.getElementById("inpSfPath");
    if (inp && !inp.value) inp.value = path;
  }
  if (name) txt.title = name;
}

async function copyPgn() {
  const res = await fetch("/api/game/pgn");
  const data = await res.json();
  try {
    await navigator.clipboard.writeText(data.pgn);
    document.getElementById("botThought").textContent = "PGN copiado al portapapeles.";
  } catch (e) {
    document.getElementById("botThought").textContent = "No se pudo copiar automáticamente.";
  }
}

async function downloadPgn() {
  const res = await fetch("/api/game/pgn");
  const data = await res.json();
  const blob = new Blob([data.pgn], { type: "application/x-chess-pgn" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "chessmirror_partida.pgn";
  a.click();
  URL.revokeObjectURL(url);
}

async function showHint() {
  const disp = getDisplay();
  const fen = disp.fen;
  document.getElementById("botThought").textContent = "Calculando la mejor jugada…";
  try {
    const res = await fetch("/api/eval", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fen, multipv: 3, time: 0.6 }),
    });
    const data = await res.json();
    if (!data.ok) {
      document.getElementById("botThought").textContent = data.error || "No se pudo calcular la pista.";
      return;
    }
    if (data.best_uci) {
      appState.arrow = {
        from: data.best_uci.slice(0, 2),
        to: data.best_uci.slice(2, 4),
        color: "#95cc5c",
      };
    }
    const box = document.getElementById("engineLinesBox");
    box.classList.remove("hidden");
    box.innerHTML = data.lines.map((l, i) => `
      <div class="engine-line">
        <span class="engine-eval">${formatEval(l.cp)}</span>
        <span class="engine-pv">${i + 1}. ${l.pv_san || l.san}</span>
      </div>`).join("");
    document.getElementById("botThought").textContent =
      `Pista: ${data.best_san} (${formatEval(data.eval_cp)}). Flecha dibujada en el tablero.`;
    renderBoard();
  } catch (e) {
    document.getElementById("botThought").textContent = "Error pidiendo la pista.";
  }
}

// ---------------- Eventos ----------------
document.querySelectorAll(".rail-btn").forEach(btn => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

document.getElementById("btnFlip").onclick = () => {
  appState.orientation = appState.orientation === "white" ? "black" : "white";
  renderPlayerBars();
  renderBoard();
};
document.getElementById("btnFlipBoard").onclick = () => document.getElementById("btnFlip").click();

document.getElementById("btnNewGame").onclick = async () => {
  if (appState.startingGame) return;
  cancelFightForNewGame();
  const startBtn = document.getElementById("btnNewGame");
  appState.startingGame = true;
  startBtn.disabled = true;
  try {
    appState.analysisMode = false;
    appState.viewPly = null;
    appState.selectedSq = null;
    appState.arrow = null;
    document.getElementById("engineLinesBox").classList.add("hidden");
    const res = await fetch("/api/game/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        player_color: document.getElementById("selColor").value,
        mode: document.getElementById("selMode").value,
        strength: document.getElementById("selStrength").value,
        username: appState.profile ? appState.profile.username : "",
        bot_profile: appState.botProfile || "",
      }),
    });
    const data = await res.json();
    if (data.ok === false) {
      alert(data.error || "No se pudo empezar la partida.");
      return;
    }
    appState.game = data;
    appState.orientation = data.player_color;
    document.getElementById("botThought").textContent = data.bot_thought || "Nueva partida iniciada.";
    renderPlayerBars();
    renderLiveMoves();
    renderBoard();
  } catch (e) {
    alert("No se pudo empezar la partida: " + (e.message || "error de conexión."));
  } finally {
    appState.startingGame = false;
    startBtn.disabled = false;
  }
};

document.getElementById("btnUndo").onclick = async () => {
  const res = await fetch("/api/game/undo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plies: 2 }),
  });
  const data = await res.json();
  if (data.ok === false) {
    document.getElementById("botThought").textContent = data.error || "No se pudo deshacer.";
    return;
  }
  appState.game = data;
  appState.viewPly = null;
  appState.arrow = null;
  document.getElementById("botThought").textContent = data.bot_thought || "Jugada deshecha.";
  renderPlayerBars();
  renderLiveMoves();
  renderBoard();
};

document.getElementById("btnResign").onclick = async () => {
  if (!confirm("¿Seguro que quieres rendirte?")) return;
  const res = await fetch("/api/game/resign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "resign" }),
  });
  const data = await res.json();
  appState.game = data;
  document.getElementById("botThought").textContent = "Te has rendido. Pulsa 'Jugar Nueva Partida' para la revancha.";
  renderBoard();
};

document.getElementById("btnDraw").onclick = async () => {
  const res = await fetch("/api/game/resign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "draw" }),
  });
  const data = await res.json();
  appState.game = data;
  document.getElementById("botThought").textContent = "Tablas acordadas.";
  renderBoard();
};

document.getElementById("btnCopyPgn").onclick = copyPgn;
document.getElementById("btnDownloadPgn").onclick = downloadPgn;
document.getElementById("btnHint").onclick = showHint;

document.getElementById("btnLoadFen").onclick = () => {
  document.getElementById("fenError").classList.add("hidden");
  document.getElementById("fenModal").classList.remove("hidden");
};
document.getElementById("btnCancelFen").onclick = () => document.getElementById("fenModal").classList.add("hidden");
document.getElementById("btnStartFen").onclick = async () => {
  if (appState.startingGame) return;
  cancelFightForNewGame();
  const fen = document.getElementById("inpFen").value.trim();
  const err = document.getElementById("fenError");
  err.classList.add("hidden");
  appState.startingGame = true;
  try {
    const res = await fetch("/api/game/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fen,
        mode: document.getElementById("selMode").value,
        strength: document.getElementById("selStrength").value,
        username: appState.profile ? appState.profile.username : "",
        bot_profile: appState.botProfile || "",
      }),
    });
    const data = await res.json();
    if (data.ok === false) {
      err.textContent = data.error || "FEN inválido.";
      err.classList.remove("hidden");
      return;
    }
    appState.game = data;
    appState.analysisMode = false;
    appState.viewPly = null;
    appState.orientation = data.player_color;
    document.getElementById("fenModal").classList.add("hidden");
    document.getElementById("botThought").textContent = "Posición cargada desde FEN.";
    renderPlayerBars();
    renderLiveMoves();
    renderBoard();
  } finally {
    appState.startingGame = false;
  }
};

document.getElementById("btnAnalyzeLive").onclick = async () => {
  const res = await fetch("/api/game/pgn");
  const data = await res.json();
  if (!data.pgn || (appState.game.history || []).length < 2) {
    alert("Juega al menos un par de movimientos primero.");
    return;
  }
  startAnalysis(data.pgn, null, document.getElementById("btnAnalyzeLive"));
};

document.getElementById("btnPrevMove").onclick = () => {
  const max = (appState.game.history || []).length;
  if (appState.viewPly === null) appState.viewPly = Math.max(0, max - 1);
  else appState.viewPly = Math.max(0, appState.viewPly - 1);
  renderLiveMoves(); renderBoard();
};
document.getElementById("btnNextMove").onclick = () => {
  const max = (appState.game.history || []).length;
  if (appState.viewPly === null) return;
  appState.viewPly = Math.min(max, appState.viewPly + 1);
  if (appState.viewPly >= max) appState.viewPly = null;
  renderLiveMoves(); renderBoard();
};
document.getElementById("btnLastMove").onclick = () => {
  appState.viewPly = null;
  appState.arrow = null;
  renderLiveMoves(); renderBoard();
};

// Controles de revisión
document.getElementById("revFirst").onclick = () => {
  appState.analysisPly = 0;
  renderAnalysisMoves(); renderBoard();
};
document.getElementById("revPrev").onclick = () => {
  appState.analysisPly = Math.max(0, appState.analysisPly - 1);
  renderAnalysisMoves(); renderBoard();
};
document.getElementById("revNext").onclick = () => {
  const total = appState.analysis ? appState.analysis.moves.length : 0;
  appState.analysisPly = Math.min(total, appState.analysisPly + 1);
  renderAnalysisMoves(); renderBoard();
};
document.getElementById("revLast").onclick = () => {
  appState.analysisPly = appState.analysis ? appState.analysis.moves.length : 0;
  renderAnalysisMoves(); renderBoard();
};
document.getElementById("revClose").onclick = () => {
  appState.analysisMode = false;
  document.getElementById("analysisSummaryBox").classList.add("hidden");
  document.getElementById("countsTableBox").classList.add("hidden");
  document.getElementById("evalGraphWrap").classList.add("hidden");
  document.getElementById("reviewMovesBox").classList.add("hidden");
  document.getElementById("reviewControls").classList.add("hidden");
  renderBoard();
};

// Fuente de análisis
document.getElementById("selAnalysisSource").onchange = () => {
  const value = document.getElementById("selAnalysisSource").value;
  document.getElementById("analysisGameField").classList.toggle("hidden", value !== "history");
  if (value === "manual") {
    document.getElementById("pgnError").classList.add("hidden");
    document.getElementById("pgnModal").classList.remove("hidden");
  }
};

document.getElementById("btnStartAnalysis").onclick = () => {
  const source = document.getElementById("selAnalysisSource").value;
  if (source === "live") {
    document.getElementById("btnAnalyzeLive").click();
    return;
  }
  if (source === "manual") {
    document.getElementById("pgnModal").classList.remove("hidden");
    return;
  }
  const sel = document.getElementById("selAnalysisGame");
  const p = appState.profile;
  if (!p || !p.games) {
    alert("No hay partidas importadas.");
    return;
  }
  const game = p.games.find(g => g.id === sel.value);
  if (!game) {
    alert("Elige una partida del historial.");
    return;
  }
  startAnalysis(game.pgn, game.id, document.getElementById("btnStartAnalysis"));
};

// Modal PGN manual
document.getElementById("btnCancelPgn").onclick = () => document.getElementById("pgnModal").classList.add("hidden");
document.getElementById("inpPgnFile").onchange = (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    document.getElementById("inpPgnText").value = String(reader.result || "");
  };
  reader.readAsText(file);
};
document.getElementById("btnAnalyzePgn").onclick = () => {
  const pgn = document.getElementById("inpPgnText").value.trim();
  const err = document.getElementById("pgnError");
  err.classList.add("hidden");
  if (!pgn) {
    err.textContent = "Pega un PGN o carga un archivo.";
    err.classList.remove("hidden");
    return;
  }
  document.getElementById("pgnModal").classList.add("hidden");
  startAnalysis(pgn, null, null);
};

// Modal Importar Chess.com
document.getElementById("btnOpenImport").onclick = () => {
  document.getElementById("importError").classList.add("hidden");
  document.getElementById("importModal").classList.remove("hidden");
};
document.getElementById("btnCancelImport").onclick = () => document.getElementById("importModal").classList.add("hidden");
document.getElementById("btnDoImport").onclick = async () => {
  const btn = document.getElementById("btnDoImport");
  const err = document.getElementById("importError");
  const username = document.getElementById("inpUsername").value.trim();
  const limit = parseInt(document.getElementById("inpLimit").value, 10) || 60;
  const asBot = document.getElementById("chkImportAsBot").checked;
  err.classList.add("hidden");
  btn.disabled = true;
  btn.textContent = "Descargando partidas...";

  try {
    const res = await fetch("/api/chesscom/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, limit, as_bot: asBot }),
    });
    const data = await res.json();
    if (!data.ok) {
      err.textContent = data.error || "Error al importar.";
      err.classList.remove("hidden");
      return;
    }

    if (asBot) {
      appState.botProfile = data.profile.username;
      try { localStorage.setItem("cm_bot_profile", appState.botProfile); } catch (e) { /* sin localStorage */ }
      document.getElementById("importModal").classList.add("hidden");
      await loadProfiles(data.profile.username);
      switchTab("profile");
      renderPlayerBars();
      document.getElementById("botThought").textContent =
        `Perfil de ${data.profile.username} guardado como bot rival. ` +
        `Puedes enfrentarte a él en la pestaña Jugar.`;
      if (document.getElementById("chkAutoAnalyze").checked) {
        startBulkAnalysis(data.profile.username);
      }
      return;
    }

    appState.profile = data.profile;
    document.getElementById("importModal").classList.add("hidden");
    renderProfile();
    renderGamesHistory();
    renderPlayerBars();
    populateAnalysisGames();
    await loadProfiles(data.profile.username);
    switchTab("profile");
    document.getElementById("botThought").textContent =
      `¡Historial de ${data.profile.username} absorbido! Ya conozco tus aperturas y debilidades.`;
    if (document.getElementById("chkAutoAnalyze").checked) {
      startBulkAnalysis();
    }
  } catch (e) {
    err.textContent = "No se pudo importar: " + (e.message || "error de conexión con el servidor.");
    err.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Descargar y Aprender";
  }
};

// Perfil: borrar
document.getElementById("btnDeleteProfile").onclick = async () => {
  if (!appState.profile) return;
  if (!confirm(`¿Borrar el perfil de ${appState.profile.username}? Se perderá el historial aprendido.`)) return;
  const res = await fetch("/api/profile/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: appState.profile.username }),
  });
  const data = await res.json();
  if (data.ok) {
    if ((appState.botProfile || "").toLowerCase() === appState.profile.username.toLowerCase()) {
      appState.botProfile = "";
      try { localStorage.removeItem("cm_bot_profile"); } catch (e) { /* sin localStorage */ }
    }
    appState.profile = null;
    appState.spyUsername = "";
    renderProfile();
    renderGamesHistory();
    renderPlayerBars();
    populateAnalysisGames();
    await loadProfiles();
    const spySel = document.getElementById("selSpyProfile");
    await loadSpyProfile(spySel ? spySel.value : "");
    document.getElementById("botThought").textContent = "Perfil eliminado. Importa otro usuario cuando quieras.";
  }
};
document.getElementById("btnRefreshProfile").onclick = () => {
  if (!appState.profile) {
    document.getElementById("btnOpenImport").click();
    return;
  }
  document.getElementById("inpUsername").value = appState.profile.username;
  document.getElementById("btnOpenImport").click();
};

// Ajustes
document.getElementById("btnOpenSettings").onclick = () => {
  document.getElementById("settingsError").classList.add("hidden");
  fillSettingsForm();
  document.getElementById("settingsModal").classList.remove("hidden");
};
document.getElementById("btnOpenSf").onclick = () => {
  document.getElementById("settingsError").classList.add("hidden");
  fillSettingsForm();
  document.getElementById("settingsModal").classList.remove("hidden");
};
document.getElementById("btnCancelSettings").onclick = () => document.getElementById("settingsModal").classList.add("hidden");
document.getElementById("btnSaveSettings").onclick = saveSettings;
document.getElementById("btnSaveSf").onclick = saveStockfishPath;
document.querySelectorAll(".preset-btn").forEach(btn => {
  btn.onclick = () => applyPreset(btn.dataset.preset);
});

// Sliders con etiqueta
const sliderLabels = [
  ["rngThink", "lblThink", v => Number(v).toFixed(2)],
  ["rngSkill", "lblSkill", v => v],
  ["rngElo", "lblElo", v => v],
  ["rngCpDrop", "lblCpDrop", v => v],
  ["rngRandom", "lblRandom", v => v],
  ["rngMultipv", "lblMultipv", v => v],
  ["rngMirror", "lblMirror", v => v],
  ["rngCounter", "lblCounter", v => v],
];
sliderLabels.forEach(([id, labelId, fmt]) => {
  const input = document.getElementById(id);
  const label = document.getElementById(labelId);
  if (input && label) input.addEventListener("input", () => { label.textContent = fmt(input.value); });
});

// Toggles rápidos de la pestaña Jugar
function bindQuickToggle(id, key) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("change", async () => {
    appState.config.bot = { ...botCfg(), [key]: el.checked };
    if (key === "show_badges") appState.showBadges = el.checked;
    if (key === "show_arrows") appState.showArrows = el.checked;
    if (key === "sound") appState.sound = el.checked;
    if (key === "coach") appState.config.bot.coach = el.checked;
    syncToggles();
    renderBoard();
    await fetch("/api/config/bot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [key]: el.checked }),
    });
  });
}
bindQuickToggle("chkBadges", "show_badges");
bindQuickToggle("chkArrows", "show_arrows");
bindQuickToggle("chkSound", "sound");
bindQuickToggle("chkCoach", "coach");

// Perfiles de bot y ficha del rival
document.getElementById("selBotProfile").addEventListener("change", (e) => {
  appState.botProfile = e.target.value;
  try { localStorage.setItem("cm_bot_profile", appState.botProfile); } catch (err) { /* sin localStorage */ }
  renderPlayerBars();
  document.getElementById("botThought").textContent = appState.botProfile
    ? `La próxima partida el bot imitará a ${appState.botProfile}: sus aperturas, jugadas y estilo.`
    : "El bot volverá a adaptarse a tu propio perfil.";
  const spyName = appState.botProfile || (appState.profile ? appState.profile.username : "");
  loadSpyProfile(spyName);
});

document.getElementById("selSpyProfile").addEventListener("change", (e) => {
  appState.spyUsername = e.target.value;
  loadSpyProfile(e.target.value);
});

document.getElementById("btnRefreshSpy").onclick = () => {
  const sel = document.getElementById("selSpyProfile");
  loadSpyProfile(sel ? sel.value : "");
};

// Filtros del historial
["selFilterResult", "selFilterColor", "selFilterTime"].forEach(id => {
  document.getElementById(id).addEventListener("change", renderGamesHistory);
});

// Análisis masivo del historial
document.getElementById("btnAnalyzeAll").onclick = startBulkAnalysis;
document.getElementById("selBulkSpeed").onchange = updateBulkPanel;
document.getElementById("chkOnlyPending").onchange = updateBulkPanel;
document.getElementById("btnCancelBulk").onclick = async () => {
  if (!appState.bulkJobId) return;
  try {
    const res = await fetch(`/api/analyze/bulk_cancel/${appState.bulkJobId}`, { method: "POST" });
    const data = await res.json();
    setBulkProgress(null, data.message || "Cancelando…");
  } catch (e) {
    setBulkProgress(null, "No se pudo cancelar; inténtalo de nuevo.");
  }
};

// Atajos de teclado
document.addEventListener("keydown", (e) => {
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return;
  if (e.key === "ArrowLeft") {
    e.preventDefault();
    if (appState.analysisMode) document.getElementById("revPrev").click();
    else document.getElementById("btnPrevMove").click();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    if (appState.analysisMode) document.getElementById("revNext").click();
    else document.getElementById("btnNextMove").click();
  } else if (e.key === "Home") {
    if (appState.analysisMode) document.getElementById("revFirst").click();
  } else if (e.key === "End") {
    if (appState.analysisMode) document.getElementById("revLast").click();
    else document.getElementById("btnLastMove").click();
  } else if (e.key.toLowerCase() === "f") {
    document.getElementById("btnFlip").click();
  } else if (e.key.toLowerCase() === "h") {
    showHint();
  } else if (e.key.toLowerCase() === "z" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    document.getElementById("btnUndo").click();
  }
});

// ---------------- Historial de partidas en selector de análisis ----------------
function populateAnalysisGames() {
  const sel = document.getElementById("selAnalysisGame");
  const p = appState.profile;
  sel.innerHTML = "";
  if (!p || !p.games || !p.games.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Sin partidas importadas";
    sel.appendChild(opt);
    return;
  }
  p.games.slice(0, 100).forEach(g => {
    const opt = document.createElement("option");
    opt.value = g.id;
    const res = g.outcome === "w" ? "V" : g.outcome === "l" ? "D" : "T";
    opt.textContent = `${res} vs ${g.opponent || "?"} · ${g.time_class} · ${g.moves} jug.${g.analyzed ? " ✓" : ""}`;
    sel.appendChild(opt);
  });
}

// ---------------- Arranque ----------------
async function loadLastAnalysis() {
  try {
    const res = await fetch("/api/analysis/last");
    if (!res.ok) return;
    const data = await res.json();
    if (data.ok && data.result) {
      appState.analysis = data.result;
      appState.analysisPly = 0;
      renderAnalysisSummary(data.result);
      drawEvalGraph(data.result.moves);
      renderAnalysisMoves();
    }
  } catch (e) { /* sin análisis previo */ }
}

async function init() {
  let data;
  try {
    const res = await fetch("/api/status");
    data = await res.json();
  } catch (e) {
    const bubble = document.getElementById("botThought");
    if (bubble) {
      bubble.textContent = "No se puede conectar con el servidor. Abre una ventana y ejecuta «python app.py».";
    }
    return;
  }
  appState.game = data.game;
  appState.profile = data.profile;
  appState.profiles = data.profiles || [];
  appState.botProfile = data.bot_profile || "";
  if (!appState.botProfile) {
    try {
      const saved = localStorage.getItem("cm_bot_profile") || "";
      if (saved) appState.botProfile = saved;
    } catch (e) { /* sin localStorage */ }
  }
  try {
    appState.botFight.white = localStorage.getItem("cm_fight_white") || "";
    appState.botFight.black = localStorage.getItem("cm_fight_black") || "";
  } catch (e) { /* sin localStorage */ }
  appState.config.bot = data.bot_config || {};
  appState.orientation = data.game.player_color || "white";

  updateSfIndicator(data.stockfish_connected, data.stockfish_path, data.stockfish_name);
  syncToggles();
  applyTheme();
  renderPlayerBars();
  renderLiveMoves();
  renderProfile();
  renderGamesHistory();
  populateAnalysisGames();
  populateBotProfileSelect();
  populateSpySelect();
  populateFightSelects();
  renderBoard();

  if (data.app_version !== EXPECTED_APP_VERSION) {
    document.getElementById("botThought").textContent =
      "⚠ Tu servidor tiene una versión antigua del programa. Cierra la ventana donde ejecutaste " +
      "«python app.py» y vuelve a abrirlo para cargar el combate de bots y las piezas nuevas.";
  } else if (data.game && data.game.bot_vs_bot && !data.game.is_game_over) {
    const status = document.getElementById("fightStatus");
    if (status) status.textContent = "Hay un combate en pausa. Pulsa «Empezar combate» para continuarlo.";
  }
  loadLastAnalysis();
  const spySel = document.getElementById("selSpyProfile");
  if (spySel && spySel.value) loadSpyProfile(spySel.value);
}

init().then(() => {
  resumeBulkJob();
});
