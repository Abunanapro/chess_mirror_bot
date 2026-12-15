import glob
import io
import json
import math
import os
import random
import shutil
import threading
import time
import uuid
import webbrowser
from collections import defaultdict

import chess
import chess.engine
import chess.pgn
import requests
from flask import Flask, jsonify, render_template, request

app = Flask(__name__)

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(DATA_DIR, exist_ok=True)
CONFIG_PATH = os.path.join(DATA_DIR, "config.json")
LAST_ANALYSIS_PATH = os.path.join(DATA_DIR, "last_analysis.json")

USER_AGENT = "ChessMirrorLocalBot/2.0 (contact: local-desktop-user@example.com)"

# Versión del backend. El frontend la compara con la que espera para avisar
# de que la ventana de `python app.py` sigue con código viejo.
APP_VERSION = "2.4.0"

# ---------------------------------------------------------
# Configuración del bot (valores por defecto)
# ---------------------------------------------------------
DEFAULT_BOT = {
    "name": "ChessMirror Bot",
    # Motor
    "think_time": 0.4,          # segundos que piensa el bot por jugada
    "multipv": 5,               # líneas candidatas que evalúa
    "skill_level": 20,          # 0-20 (20 = sin límite)
    "use_elo_limit": False,     # limitar fuerza por ELO
    "elo_limit": 1800,          # ELO objetivo si se limita
    "threads": 0,               # 0 = automático
    "hash_mb": 0,               # 0 = automático
    "max_cp_drop": 0,           # 0 = automático según ELO; si >0, concesión máxima en centipeones
    "randomness": 6,            # ruido aleatorio en cp para no repetir partidas
    # Personalidad / heurísticas
    "mirror_chance": 35,        # % de copiar tus jugadas favoritas (modo adaptativo)
    "counter_chance": 45,       # % de usar contraataques de tu historial
    "complicate": True,         # complicar posiciones si fallas tácticamente
    "simplify": True,           # cambiar damas si flojeas en finales
    "prophylaxis": True,        # jugar profilaxis ante tu agresividad
    "openings_variety": True,   # variar primeras jugadas
    # Interfaz
    "show_badges": True,
    "show_arrows": True,
    "sound": True,
    "board_theme": "green",
    "coach": True,
}

BADGE_ORDER = ["brilliant", "great", "best", "excellent", "good",
               "inaccuracy", "mistake", "blunder", "miss"]


def default_config():
    return {"stockfish_path": "", "last_username": "", "bot": dict(DEFAULT_BOT)}


def load_config():
    cfg = default_config()
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                cfg.update({k: v for k, v in raw.items() if k != "bot"})
                bot = dict(DEFAULT_BOT)
                bot.update(raw.get("bot") or {})
                cfg["bot"] = bot
        except Exception:
            pass
    return cfg


def save_config(cfg):
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)


def get_bot_config(cfg=None):
    cfg = cfg or load_config()
    bot = dict(DEFAULT_BOT)
    bot.update(cfg.get("bot") or {})
    return bot


def clamp(value, low, high):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return low
    return max(low, min(high, value))


# ---------------------------------------------------------
# Utilidades de Stockfish y Evaluación
# ---------------------------------------------------------
engine_lock = threading.Lock()
engine_instance = None
engine_path_active = None


def detect_stockfish_path():
    cfg = load_config()
    saved = str(cfg.get("stockfish_path", "")).strip()
    if saved and os.path.isfile(saved):
        return saved

    base_dir = os.path.dirname(os.path.abspath(__file__))
    candidates = []
    for pattern in [
        os.path.join(base_dir, "stockfish*"),
        os.path.join(base_dir, "stockfish*", "stockfish*"),
        os.path.join(base_dir, "stockfish*", "stockfish*", "stockfish*"),
        os.path.join(base_dir, "bin", "stockfish*"),
    ]:
        for path in glob.glob(pattern):
            if os.path.isfile(path) and (
                path.lower().endswith(".exe") or os.access(path, os.X_OK)
            ):
                candidates.append(path)

    if candidates:
        return candidates[0]

    which_sf = shutil.which("stockfish")
    if which_sf:
        return which_sf

    for common in [
        "/usr/games/stockfish",
        "/usr/local/bin/stockfish",
        "/opt/homebrew/bin/stockfish",
        "C:\\stockfish\\stockfish.exe",
    ]:
        if os.path.isfile(common):
            return common
    return ""


def configure_engine(eng, for_bot=False, bot_cfg=None):
    """Aplica opciones UCI al motor. Las de personalidad solo al jugar."""
    if eng is None:
        return
    bot_cfg = bot_cfg or get_bot_config()
    opts = {}
    threads = int(clamp(bot_cfg.get("threads", 0), 0, 128))
    if threads > 0:
        opts["Threads"] = threads
    hash_mb = int(clamp(bot_cfg.get("hash_mb", 0), 0, 4096))
    if hash_mb > 0:
        opts["Hash"] = hash_mb

    if for_bot:
        opts["Skill Level"] = int(clamp(bot_cfg.get("skill_level", 20), 0, 20))
        if bot_cfg.get("use_elo_limit"):
            opts["UCI_LimitStrength"] = True
            opts["UCI_Elo"] = int(clamp(bot_cfg.get("elo_limit", 1800), 1320, 3190))
        else:
            opts["UCI_LimitStrength"] = False
    else:
        opts["Skill Level"] = 20
        opts["UCI_LimitStrength"] = False

    try:
        eng.configure(opts)
    except Exception:
        try:
            eng.configure({"Skill Level": 20, "UCI_LimitStrength": False})
        except Exception:
            pass


def get_engine():
    global engine_instance, engine_path_active
    path = detect_stockfish_path()
    if not path:
        return None
    if engine_instance is not None and engine_path_active == path:
        try:
            engine_instance.ping()
            return engine_instance
        except Exception:
            try:
                engine_instance.quit()
            except Exception:
                pass
            engine_instance = None

    try:
        engine_instance = chess.engine.SimpleEngine.popen_uci(path)
        engine_path_active = path
        try:
            configure_engine(engine_instance, for_bot=False)
        except Exception:
            pass
        return engine_instance
    except Exception:
        engine_instance = None
        engine_path_active = None
        return None


def engine_display_name():
    eng = get_engine()
    if eng is None:
        return ""
    try:
        return (eng.id or {}).get("name", "") or ""
    except Exception:
        return ""


def close_engine():
    global engine_instance
    if engine_instance is not None:
        try:
            engine_instance.quit()
        except Exception:
            pass
        engine_instance = None


def cp_to_win_pct(cp):
    cp = max(-1000, min(1000, cp))
    return 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * cp)) - 1.0)


def move_accuracy_from_win(win_before, win_after):
    diff = max(0.0, win_before - win_after)
    acc = 103.1668 * math.exp(-0.04354 * diff) - 3.1669
    return max(0.0, min(100.0, acc))


def fen_key(board: chess.Board) -> str:
    return " ".join(board.fen().split(" ")[:4])


def parse_opening_name(headers):
    eco = headers.get("ECO", "")
    opening = headers.get("Opening", "")
    if not opening:
        eco_url = headers.get("ECOUrl", "")
        if eco_url:
            slug = eco_url.rstrip("/").split("/")[-1]
            parts = slug.split("-")
            clean_parts = []
            for p in parts:
                if any(ch.isdigit() for ch in p) and len(p) <= 4:
                    break
                clean_parts.append(p)
            opening = " ".join(clean_parts) if clean_parts else slug.replace("-", " ")
    if not opening:
        opening = "Apertura Desconocida"
    if eco and eco not in opening:
        return f"{eco} - {opening}"
    return opening


# ---------------------------------------------------------
# Motor fallback simple si Stockfish aún no está instalado
# ---------------------------------------------------------
PIECE_VAL = {
    chess.PAWN: 100,
    chess.KNIGHT: 320,
    chess.BISHOP: 330,
    chess.ROOK: 500,
    chess.QUEEN: 900,
    chess.KING: 20000,
}

PIECE_VAL_POINTS = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}


def simple_eval(board: chess.Board) -> int:
    if board.is_checkmate():
        return -10000 if board.turn == chess.WHITE else 10000
    if board.is_stalemate() or board.is_insufficient_material():
        return 0
    score = 0
    for sq, piece in board.piece_map().items():
        val = PIECE_VAL[piece.piece_type]
        file_idx = chess.square_file(sq)
        rank_idx = chess.square_rank(sq)
        center_bonus = (3.5 - abs(3.5 - file_idx)) + (3.5 - abs(3.5 - rank_idx))
        pos = int(center_bonus * (6 if piece.piece_type != chess.KING else -4))
        if piece.color == chess.WHITE:
            score += val + pos
        else:
            score -= val + pos
    return score


def fallback_multipv(board: chess.Board, top_n=5):
    turn_sign = 1 if board.turn == chess.WHITE else -1
    results = []
    legal = list(board.legal_moves)
    random.shuffle(legal)
    for move in legal:
        board.push(move)
        if board.is_checkmate():
            cp_white = 10000 * turn_sign
        else:
            opp_best = None
            opp_moves = list(board.legal_moves)
            if not opp_moves:
                opp_best = simple_eval(board)
            else:
                important = [m for m in opp_moves if board.is_capture(m) or board.gives_check(m)]
                sample = important[:10] if important else opp_moves[:8]
                for om in sample:
                    board.push(om)
                    ev = simple_eval(board)
                    board.pop()
                    if opp_best is None:
                        opp_best = ev
                    elif board.turn == chess.WHITE:
                        opp_best = max(opp_best, ev)
                    else:
                        opp_best = min(opp_best, ev)
                if opp_best is None:
                    opp_best = simple_eval(board)
            cp_white = opp_best
        board.pop()
        results.append({"move": move, "pov_cp": cp_white * turn_sign, "white_cp": cp_white})
    results.sort(key=lambda x: x["pov_cp"], reverse=True)
    return results[:top_n]


# ---------------------------------------------------------
# Evaluación de líneas y clasificación de jugadas
# ---------------------------------------------------------
def summarize_infos(infos, board):
    """Convierte la salida de Stockfish en líneas ordenadas desde el punto de vista del que mueve."""
    if infos is None:
        return {"lines": [], "best_uci": None, "best_cp": 0, "best_mate": None, "second_cp": None}
    if not isinstance(infos, list):
        infos = [infos]
    lines = []
    for info in infos:
        pv = info.get("pv") or []
        score = info.get("score")
        if not pv or score is None:
            continue
        white_score = score.white()
        lines.append({
            "uci": pv[0].uci(),
            "cp": white_score.score(mate_score=10000),
            "mate": white_score.mate(),
            "depth": info.get("depth"),
            "pv": list(pv),
        })
    lines.sort(key=lambda item: item["cp"], reverse=(board.turn == chess.WHITE))
    best = lines[0] if lines else None
    second = lines[1] if len(lines) > 1 else None
    return {
        "lines": lines,
        "best_uci": best["uci"] if best else None,
        "best_cp": best["cp"] if best else 0,
        "best_mate": best["mate"] if best else None,
        "second_cp": second["cp"] if second else None,
    }


def is_sacrifice(board, move):
    """Heurística: la pieza queda colgada o se entrega más material del que se captura."""
    piece = board.piece_at(move.from_square)
    if piece is None or piece.piece_type == chess.KING:
        return False
    value = PIECE_VAL[piece.piece_type]
    gain = 0
    if board.is_capture(move):
        captured = board.piece_at(move.to_square)
        gain = PIECE_VAL[captured.piece_type] if captured else PIECE_VAL[chess.PAWN]
    board.push(move)
    try:
        opponent = board.turn
        target = move.to_square
        if not board.is_attacked_by(opponent, target):
            return False
        defenders = board.attackers(not opponent, target)
        attackers = board.attackers(opponent, target)
        cheapest = min(
            (PIECE_VAL[board.piece_at(a).piece_type] for a in attackers if board.piece_at(a)),
            default=99999,
        )
        defended = len(defenders) > 0
        return (not defended or cheapest < value) and (value - gain) >= 150
    finally:
        board.pop()


def classify_move(cp_loss, win_loss, is_best, only_move, sacrifice,
                  eval_after_pov, missed_mate, was_winning=False):
    """Devuelve la etiqueta de calidad estilo Chess.com."""
    if missed_mate:
        return "miss"
    if is_best and sacrifice and eval_after_pov >= -80:
        return "brilliant"
    if is_best and only_move and not was_winning and eval_after_pov > -9000:
        return "great"
    if cp_loss <= 10 or win_loss <= 1.5:
        return "best" if is_best else "excellent"
    if win_loss <= 4:
        return "good"
    if win_loss <= 9:
        return "inaccuracy"
    if win_loss <= 18:
        return "mistake"
    return "blunder"


def empty_counts():
    return {key: 0 for key in BADGE_ORDER}


# ---------------------------------------------------------
# Análisis completo de una partida (PGN)
# ---------------------------------------------------------
def analyse_game(pgn_text, time_per_move=0.15, progress_cb=None):
    game = chess.pgn.read_game(io.StringIO(pgn_text))
    if game is None:
        raise ValueError("PGN inválido o vacío.")

    mainline = list(game.mainline_moves())
    if not mainline:
        raise ValueError("El PGN no contiene jugadas.")

    speed = clamp(time_per_move, 0.03, 2.0)
    board = game.board()
    moves_analysis = []
    acc = {"white": [], "black": []}
    cpl = {"white": [], "black": []}
    counts = {"white": empty_counts(), "black": empty_counts()}
    best_moves = {"white": 0, "black": 0}

    def run_engine(multipv_lines):
        """Pide análisis al motor manteniendo el bloqueo solo durante la consulta."""
        with engine_lock:
            eng = get_engine()
            if eng is None:
                raise RuntimeError(
                    "Stockfish no está configurado. Descarga Stockfish y ponlo en la carpeta "
                    "del programa o configura su ruta en Ajustes."
                )
            configure_engine(eng, for_bot=False)
            infos = eng.analyse(board, chess.engine.Limit(time=speed), multipv=multipv_lines)
        # Cedemos el turno para que jugar en vivo no se sienta bloqueado.
        time.sleep(0.02)
        return infos

    infos = run_engine(3)
    prev = summarize_infos(infos, board)

    for idx, mv in enumerate(mainline):
        mover = board.turn
        mover_key = "white" if mover == chess.WHITE else "black"
        san = board.san(mv)

        before_cp_white = prev["best_cp"]
        before_pov = before_cp_white if mover == chess.WHITE else -before_cp_white
        win_before = cp_to_win_pct(before_pov)
        was_winning = before_pov >= 300

        best_uci = prev["best_uci"]
        best_move = None
        if best_uci:
            try:
                candidate = chess.Move.from_uci(best_uci)
                if candidate in board.legal_moves:
                    best_move = candidate
            except Exception:
                best_move = None
        best_san = board.san(best_move) if best_move else san
        is_best = bool(best_move) and mv == best_move

        second_cp = prev["second_cp"]
        only_move = second_cp is not None and abs(second_cp - before_cp_white) >= 120
        sacrifice = is_sacrifice(board, mv) if is_best else False

        board.push(mv)
        after_summary = None
        if board.is_checkmate():
            after_cp_white = 10000 if mover == chess.WHITE else -10000
        elif board.is_game_over():
            after_cp_white = 0
        else:
            infos_after = run_engine(1)
            after_summary = summarize_infos(infos_after, board)
            after_cp_white = after_summary["best_cp"]

        after_pov = after_cp_white if mover == chess.WHITE else -after_cp_white
        win_after = cp_to_win_pct(after_pov)
        cp_loss = max(0.0, before_pov - after_pov)
        win_loss = max(0.0, win_before - win_after)
        missed_mate = before_pov >= 9000 and after_pov < 9000

        badge = classify_move(
            cp_loss, win_loss, is_best, only_move, sacrifice,
            after_pov, missed_mate, was_winning,
        )
        accuracy = move_accuracy_from_win(win_before, win_after)

        counts[mover_key][badge] += 1
        if badge in ("best", "great", "brilliant"):
            best_moves[mover_key] += 1
        acc[mover_key].append(accuracy)
        cpl[mover_key].append(min(500, cp_loss))

        move_number = (idx // 2) + 1
        moves_analysis.append({
            "ply": idx + 1,
            "move_number": move_number,
            "turn": mover_key,
            "san": san,
            "uci": mv.uci(),
            "from": chess.square_name(mv.from_square),
            "to": chess.square_name(mv.to_square),
            "fen_before": board.fen(),  # se sobrescribe abajo por comodidad
            "fen": board.fen(),
            "eval_before": before_cp_white,
            "eval_cp": after_cp_white,
            "cp_loss": round(cp_loss, 1),
            "win_loss": round(win_loss, 1),
            "best_san": best_san,
            "best_uci": best_uci,
            "second_cp": second_cp,
            "badge": badge,
            "accuracy": round(accuracy, 1),
            "is_best": is_best,
            "sacrifice": sacrifice,
        })
        # guardamos el FEN anterior de verdad (para previsualizar la flecha)
        try:
            tmp = board.copy()
            tmp.pop()
            moves_analysis[-1]["fen_before"] = tmp.fen()
        except Exception:
            pass

        prev = after_summary if after_summary else prev
        if board.is_game_over():
            break
        if progress_cb:
            progress_cb(idx + 1, len(mainline))

    if progress_cb and len(moves_analysis) < len(mainline):
        progress_cb(len(moves_analysis), len(mainline))

    def avg(values, default):
        return round(sum(values) / len(values), 1) if values else default

    summary = {
        "white_accuracy": avg(acc["white"], 100.0),
        "black_accuracy": avg(acc["black"], 100.0),
        "white_acpl": avg(cpl["white"], 0.0),
        "black_acpl": avg(cpl["black"], 0.0),
        "white_counts": counts["white"],
        "black_counts": counts["black"],
        "white_best_moves": best_moves["white"],
        "black_best_moves": best_moves["black"],
        "total_moves": len(moves_analysis),
    }

    return {
        "ok": True,
        "pgn": pgn_text,
        "white_player": game.headers.get("White", "Blancas"),
        "black_player": game.headers.get("Black", "Negras"),
        "result": game.headers.get("Result", "*"),
        "opening": parse_opening_name(game.headers),
        "date": game.headers.get("Date", ""),
        "moves": moves_analysis,
        **summary,
    }


def _recalc_stockfish_stats(profile):
    """Recalcula las estadísticas medias del motor a partir de las partidas analizadas."""
    analyzed_games = [g for g in profile.get("games", []) if g.get("analyzed")]
    if analyzed_games:
        profile["stockfish_stats"] = {
            "analyzed_count": len(analyzed_games),
            "avg_accuracy": round(sum(g.get("accuracy") or 0 for g in analyzed_games) / len(analyzed_games), 1),
            "avg_acpl": round(sum(g.get("acpl") or 0 for g in analyzed_games) / len(analyzed_games), 1),
            "blunders_per_game": round(sum(g.get("blunders") or 0 for g in analyzed_games) / len(analyzed_games), 2),
            "mistakes_per_game": round(sum(g.get("mistakes") or 0 for g in analyzed_games) / len(analyzed_games), 2),
        }
    return profile


def _apply_analysis_to_profile(profile, username, game_id, result):
    """Vuelca precisión y errores de una partida en el perfil (solo en memoria)."""
    if not profile or not username:
        return False

    white_name = (result.get("white_player") or "").lower()
    black_name = (result.get("black_player") or "").lower()
    user_side = None
    if white_name == username.lower():
        user_side = "white"
    elif black_name == username.lower():
        user_side = "black"
    if not user_side:
        return False

    user_acc = result["white_accuracy"] if user_side == "white" else result["black_accuracy"]
    user_acpl = result["white_acpl"] if user_side == "white" else result["black_acpl"]
    user_counts = result["white_counts"] if user_side == "white" else result["black_counts"]

    applied = False
    if game_id:
        for g in profile.get("games", []):
            if g.get("id") == game_id:
                g["analyzed"] = True
                g["accuracy"] = user_acc
                g["acpl"] = user_acpl
                g["blunders"] = user_counts.get("blunder", 0)
                g["mistakes"] = user_counts.get("mistake", 0)
                g["inaccuracies"] = user_counts.get("inaccuracy", 0)
                g["brilliant"] = user_counts.get("brilliant", 0)
                applied = True

    _recalc_stockfish_stats(profile)
    return applied


def update_profile_with_analysis(username, game_id, result):
    """Guarda precisión y errores reales en el perfil del jugador."""
    if not username:
        return None
    profile = load_profile(username)
    if not profile:
        return None

    _apply_analysis_to_profile(profile, username, game_id, result)
    save_profile(username, profile)
    return {k: v for k, v in profile.items() if k not in ("player_moves", "opponent_moves")}


# ---------------------------------------------------------
# Trabajos de análisis en segundo plano (con progreso)
# ---------------------------------------------------------
analysis_jobs = {}
analysis_jobs_lock = threading.Lock()


def _cleanup_jobs():
    now = time.time()
    with analysis_jobs_lock:
        for job_id in list(analysis_jobs.keys()):
            if now - analysis_jobs[job_id].get("created", now) > 1800:
                analysis_jobs.pop(job_id, None)


def _run_analysis_job(job_id, pgn, speed, username, game_id):
    def progress(done, total):
        with analysis_jobs_lock:
            job = analysis_jobs.get(job_id)
            if job:
                job["done"] = done
                job["total"] = total
                job["progress"] = int(done * 100 / max(1, total))

    try:
        result = analyse_game(pgn, speed, progress)
        result["profile"] = update_profile_with_analysis(username, game_id, result)
        result["analyzed_at"] = int(time.time())
        try:
            with open(LAST_ANALYSIS_PATH, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False)
        except Exception:
            pass
        with analysis_jobs_lock:
            job = analysis_jobs.get(job_id)
            if job:
                job["state"] = "done"
                job["progress"] = 100
                job["result"] = result
    except Exception as e:
        with analysis_jobs_lock:
            job = analysis_jobs.get(job_id)
            if job:
                job["state"] = "error"
                job["error"] = str(e)


# ---------------------------------------------------------
# Análisis masivo de las partidas del perfil
# ---------------------------------------------------------
bulk_jobs = {}
bulk_jobs_lock = threading.Lock()


def _cleanup_bulk_jobs():
    now = time.time()
    with bulk_jobs_lock:
        for job_id in list(bulk_jobs.keys()):
            if now - bulk_jobs[job_id].get("created", now) > 6 * 3600:
                bulk_jobs.pop(job_id, None)


def _bulk_job_update(job_id, **fields):
    with bulk_jobs_lock:
        job = bulk_jobs.get(job_id)
        if job:
            job.update(fields)


def _run_bulk_analysis(job_id, username, speed, only_pending):
    """Analiza en serie todas las partidas pendientes del perfil."""
    try:
        profile = load_profile(username)
        if not profile:
            raise RuntimeError("No se encontró el perfil del jugador.")

        games = profile.get("games", [])
        pending = [
            i for i, g in enumerate(games)
            if (not only_pending) or not g.get("analyzed")
        ]
        total_games = len(pending)

        if total_games == 0:
            _bulk_job_update(
                job_id, state="done", progress=100, done=0, total=0,
                message="Todas las partidas ya estaban analizadas.",
                stats=profile.get("stockfish_stats", {}),
            )
            return

        _bulk_job_update(
            job_id, total=total_games,
            message=f"Analizando {total_games} partidas…",
        )

        analyzed_ok = 0
        failed = 0

        for order, game_index in enumerate(pending, start=1):
            with bulk_jobs_lock:
                job = bulk_jobs.get(job_id)
                cancelled = bool(job and job.get("cancel"))
            if cancelled:
                _recalc_stockfish_stats(profile)
                save_profile(username, profile)
                _bulk_job_update(
                    job_id, state="done",
                    progress=int((order - 1) * 100 / total_games),
                    message=f"Análisis cancelado: {analyzed_ok} partidas analizadas.",
                    stats=profile.get("stockfish_stats", {}),
                )
                return

            game = games[game_index]
            _bulk_job_update(
                job_id,
                current_game=order,
                current_opponent=game.get("opponent", ""),
                message=(
                    f"Partida {order} de {total_games}: "
                    f"vs {game.get('opponent', '?')} ({game.get('time_class', '')})"
                ),
            )

            def move_progress(move_done, move_total, _order=order):
                frac = min(1.0, move_done / max(1, move_total))
                pct = int(((_order - 1) + frac) * 100 / total_games)
                _bulk_job_update(
                    job_id,
                    progress=max(0, min(99, pct)),
                    current_move=move_done,
                    current_total=move_total,
                )

            try:
                result = analyse_game(game.get("pgn", ""), speed, move_progress)
                _apply_analysis_to_profile(profile, username, game.get("id"), result)
                analyzed_ok += 1
            except Exception:
                failed += 1
                continue

            try:
                save_profile(username, profile)
            except Exception:
                pass

            game_update = {
                "analyzed": True,
                "accuracy": game.get("accuracy"),
                "acpl": game.get("acpl"),
                "blunders": game.get("blunders"),
                "mistakes": game.get("mistakes"),
                "inaccuracies": game.get("inaccuracies"),
                "brilliant": game.get("brilliant"),
            }
            with bulk_jobs_lock:
                job = bulk_jobs.get(job_id)
                if job is not None:
                    job.setdefault("results", {})[str(game.get("id"))] = game_update
            _bulk_job_update(
                job_id,
                done=order,
                progress=int(order * 100 / total_games),
                stats=profile.get("stockfish_stats", {}),
            )

        profile["updated_at"] = int(time.time())
        save_profile(username, profile)
        message = f"Análisis completado: {analyzed_ok} partidas analizadas"
        if failed:
            message += f", {failed} con errores"
        _bulk_job_update(
            job_id, state="done", progress=100,
            done=total_games, total=total_games,
            message=message + ".",
            stats=profile.get("stockfish_stats", {}),
        )
    except Exception as e:
        _bulk_job_update(job_id, state="error", error=str(e))


# ---------------------------------------------------------
# Perfilador de Jugador e Importación de Chess.com
# ---------------------------------------------------------
def profile_path_for(username: str) -> str:
    safe = "".join(c for c in username.lower() if c.isalnum() or c in "_-")
    return os.path.join(DATA_DIR, f"profile_{safe}.json")


def load_profile(username: str):
    if not username:
        return None
    p = profile_path_for(username)
    if os.path.exists(p):
        try:
            with open(p, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None
    return None


def save_profile(username: str, data: dict):
    p = profile_path_for(username)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)


PIECE_NAMES_ES = {
    chess.PAWN: "Peones",
    chess.KNIGHT: "Caballos",
    chess.BISHOP: "Alfiles",
    chess.ROOK: "Torres",
    chess.QUEEN: "Damas",
    chess.KING: "Rey",
}


def compute_deep_stats(profile):
    """
    Radiografía ampliada del jugador: primeras jugadas, uso de piezas,
    rendimiento por fase, enroque y manías. Se calcula a partir de los PGN.
    """
    profile = profile or {}
    username = profile.get("username", "")
    uname_low = username.lower()
    games = profile.get("games", [])

    first_white = defaultdict(lambda: {"count": 0, "uci": "", "san": ""})
    first_black = defaultdict(lambda: {"count": 0, "uci": "", "san": ""})
    piece_counts = defaultdict(int)
    top_moves = defaultdict(int)
    phase_results = {
        "opening": {"w": 0, "l": 0, "d": 0},
        "middlegame": {"w": 0, "l": 0, "d": 0},
        "endgame": {"w": 0, "l": 0, "d": 0},
    }
    castling = {"short": 0, "long": 0, "none": 0}

    total_player_moves = 0
    total_captures = 0
    total_checks = 0
    promotions = 0
    early_queen_trades = 0
    short_losses = 0
    long_games = 0
    timeouts = 0
    total_plies_sum = 0
    parsed = 0

    for g in games:
        pgn_text = g.get("pgn", "")
        if not pgn_text:
            continue
        try:
            game = chess.pgn.read_game(io.StringIO(pgn_text))
        except Exception:
            continue
        if game is None:
            continue

        headers = game.headers
        w_name = headers.get("White", "").lower()
        b_name = headers.get("Black", "").lower()
        if uname_low and uname_low == w_name:
            player_color = chess.WHITE
        elif uname_low and uname_low == b_name:
            player_color = chess.BLACK
        elif g.get("player_color") in ("white", "black"):
            player_color = chess.WHITE if g["player_color"] == "white" else chess.BLACK
        else:
            continue

        result_str = headers.get("Result", "*")
        if result_str == "1-0":
            outcome = "w" if player_color == chess.WHITE else "l"
        elif result_str == "0-1":
            outcome = "l" if player_color == chess.WHITE else "w"
        elif result_str == "1/2-1/2":
            outcome = "d"
        else:
            continue

        termination = headers.get("Termination", "").lower()
        if outcome == "l" and "time" in termination:
            timeouts += 1

        board = game.board()
        ply = 0
        castled_side = None
        queen_traded_early = False

        for move in game.mainline_moves():
            ply += 1
            if board.turn == player_color:
                try:
                    san = board.san(move)
                except Exception:
                    san = ""
                piece = board.piece_at(move.from_square)
                if piece:
                    piece_counts[piece.piece_type] += 1
                total_player_moves += 1

                if san:
                    top_moves[san] += 1
                    if len(board.move_stack) <= 1:
                        target = first_white if player_color == chess.WHITE else first_black
                        entry = target[san]
                        entry["count"] += 1
                        entry["uci"] = move.uci()
                        entry["san"] = san
                    if san in ("O-O", "O-O-O") and castled_side is None:
                        castled_side = "short" if san == "O-O" else "long"

                if move.promotion:
                    promotions += 1
                if board.is_capture(move):
                    total_captures += 1
                    cap_piece = board.piece_at(move.to_square)
                    if ply <= 26 and cap_piece and cap_piece.piece_type == chess.QUEEN:
                        queen_traded_early = True
                if board.gives_check(move):
                    total_checks += 1

            board.push(move)

        if queen_traded_early:
            early_queen_trades += 1
        castling[castled_side or "none"] += 1

        total_plies_sum += ply
        full_moves = (ply + 1) // 2
        if outcome == "l" and full_moves <= 20:
            short_losses += 1
        if full_moves >= 50:
            long_games += 1

        if full_moves <= 20:
            phase = "opening"
        elif full_moves <= 50:
            phase = "middlegame"
        else:
            phase = "endgame"
        phase_results[phase][outcome] += 1
        parsed += 1

    def format_first_moves(raw):
        total = sum(v["count"] for v in raw.values()) or 1
        items = sorted(raw.items(), key=lambda kv: kv[1]["count"], reverse=True)[:6]
        return [
            {
                "san": san,
                "uci": st["uci"],
                "count": st["count"],
                "pct": round(st["count"] * 100 / total),
            }
            for san, st in items
        ]

    def format_phase(st):
        total = st["w"] + st["l"] + st["d"]
        return {
            "games": total,
            "w": st["w"],
            "l": st["l"],
            "d": st["d"],
            "winrate": round((st["w"] + 0.5 * st["d"]) / total * 100, 1) if total else None,
        }

    base = max(1, total_player_moves)
    piece_usage = [
        {"piece": PIECE_NAMES_ES[pt], "count": piece_counts.get(pt, 0),
         "pct": round(piece_counts.get(pt, 0) * 100 / base, 1)}
        for pt in (chess.PAWN, chess.KNIGHT, chess.BISHOP,
                   chess.ROOK, chess.QUEEN, chess.KING)
    ]
    top_moves_list = sorted(top_moves.items(), key=lambda kv: kv[1], reverse=True)[:12]
    castled_total = castling["short"] + castling["long"]

    return {
        "games": parsed,
        "avg_game_length": round(total_plies_sum / max(1, parsed) / 2, 1),
        "first_moves_white": format_first_moves(first_white),
        "first_moves_black": format_first_moves(first_black),
        "piece_usage": piece_usage,
        "phase_results": {k: format_phase(v) for k, v in phase_results.items()},
        "castling": {
            "short": castling["short"],
            "long": castling["long"],
            "none": castling["none"],
            "rate": round(castled_total * 100 / max(1, parsed)),
        },
        "capture_rate": round(total_captures * 100 / base, 1),
        "check_rate": round(total_checks * 100 / base, 1),
        "early_queen_trade_rate": round(early_queen_trades * 100 / max(1, parsed), 1),
        "short_losses": short_losses,
        "long_games": long_games,
        "timeouts": timeouts,
        "promotions": promotions,
        "top_moves": [{"san": san, "count": count} for san, count in top_moves_list],
        "computed_at": int(time.time()),
    }


def ensure_deep_stats(username, profile, force=False):
    """Calcula y guarda la radiografía profunda si aún no existe."""
    if not profile:
        return None
    current = profile.get("deep_stats")
    if not force and isinstance(current, dict) and current.get("games"):
        return current
    try:
        stats = compute_deep_stats(profile)
    except Exception:
        return current or None
    profile["deep_stats"] = stats
    try:
        save_profile(username, profile)
        invalidate_profiles_cache()
    except Exception:
        pass
    return stats


def build_profile_from_games(username: str, raw_games: list, player_info: dict, stats_info: dict):
    uname_low = username.lower()
    total = 0
    wins = losses = draws = 0
    white_stats = {"w": 0, "l": 0, "d": 0}
    black_stats = {"w": 0, "l": 0, "d": 0}

    openings_white = defaultdict(lambda: {"g": 0, "w": 0, "l": 0, "d": 0})
    openings_black = defaultdict(lambda: {"g": 0, "w": 0, "l": 0, "d": 0})

    player_moves = defaultdict(lambda: defaultdict(lambda: {"count": 0, "w": 0, "l": 0, "d": 0, "san": ""}))
    opponent_moves = defaultdict(lambda: defaultdict(lambda: {"count": 0, "player_w": 0, "player_l": 0, "player_d": 0, "san": ""}))

    early_pawn_pushes = 0
    total_player_moves = 0
    total_captures = 0
    total_checks = 0
    early_queen_trades = 0
    short_losses = 0
    long_games = 0
    long_wins = 0
    timeouts = 0
    total_plies_sum = 0

    parsed_games = []

    for g in raw_games:
        if g.get("rules") != "chess" or "pgn" not in g:
            continue
        pgn_text = g["pgn"]
        try:
            game = chess.pgn.read_game(io.StringIO(pgn_text))
        except Exception:
            continue
        if game is None:
            continue

        headers = game.headers
        w_name = headers.get("White", "").lower()
        b_name = headers.get("Black", "").lower()
        if uname_low == w_name:
            player_color = chess.WHITE
        elif uname_low == b_name:
            player_color = chess.BLACK
        else:
            continue

        result_str = headers.get("Result", "*")
        if result_str == "1-0":
            outcome = "w" if player_color == chess.WHITE else "l"
        elif result_str == "0-1":
            outcome = "l" if player_color == chess.WHITE else "w"
        elif result_str == "1/2-1/2":
            outcome = "d"
        else:
            continue

        total += 1
        if outcome == "w":
            wins += 1
        elif outcome == "l":
            losses += 1
        else:
            draws += 1

        if player_color == chess.WHITE:
            white_stats[outcome] += 1
        else:
            black_stats[outcome] += 1

        termination = headers.get("Termination", "").lower()
        if outcome == "l" and "time" in termination:
            timeouts += 1

        opening_name = parse_opening_name(headers)
        target_op = openings_white if player_color == chess.WHITE else openings_black
        target_op[opening_name]["g"] += 1
        target_op[opening_name][outcome] += 1

        board = game.board()
        ply = 0
        queen_traded_early = False

        for move in game.mainline_moves():
            ply += 1
            fkey = fen_key(board)
            san = board.san(move)
            uci = move.uci()
            is_player_turn = (board.turn == player_color)

            if ply <= 24:
                if is_player_turn:
                    d = player_moves[fkey][uci]
                    d["count"] += 1
                    d[outcome] += 1
                    d["san"] = san
                else:
                    d = opponent_moves[fkey][uci]
                    d["count"] += 1
                    d[f"player_{outcome}"] += 1
                    d["san"] = san

            if is_player_turn:
                total_player_moves += 1
                piece = board.piece_at(move.from_square)
                if ply <= 16 and piece and piece.piece_type == chess.PAWN:
                    to_rank = chess.square_rank(move.to_square)
                    if (player_color == chess.WHITE and to_rank >= 4) or (
                        player_color == chess.BLACK and to_rank <= 3
                    ):
                        early_pawn_pushes += 1
                if board.is_capture(move):
                    total_captures += 1
                    cap_piece = board.piece_at(move.to_square)
                    if ply <= 26 and cap_piece and cap_piece.piece_type == chess.QUEEN:
                        queen_traded_early = True
                if board.gives_check(move):
                    total_checks += 1

            board.push(move)

        if queen_traded_early:
            early_queen_trades += 1
        total_plies_sum += ply
        full_moves = (ply + 1) // 2
        if outcome == "l" and full_moves <= 20:
            short_losses += 1
        if full_moves >= 40:
            long_games += 1
            if outcome == "w":
                long_wins += 1

        parsed_games.append({
            "id": g.get("url", f"game_{total}").split("/")[-1],
            "url": g.get("url", ""),
            "end_time": g.get("end_time", 0),
            "time_class": g.get("time_class", "unknown"),
            "player_color": "white" if player_color == chess.WHITE else "black",
            "opponent": headers.get("Black") if player_color == chess.WHITE else headers.get("White"),
            "opponent_rating": g.get("black", {}).get("rating") if player_color == chess.WHITE else g.get("white", {}).get("rating"),
            "player_rating": g.get("white", {}).get("rating") if player_color == chess.WHITE else g.get("black", {}).get("rating"),
            "outcome": outcome,
            "result": result_str,
            "opening": opening_name,
            "moves": full_moves,
            "pgn": pgn_text,
            "analyzed": False,
            "accuracy": None,
        })

    parsed_games.sort(key=lambda x: x["end_time"], reverse=True)

    if total == 0:
        raise ValueError("No se encontraron partidas estándar válidas para este usuario.")

    cap_rate = total_captures / max(1, total_player_moves)
    chk_rate = total_checks / max(1, total_player_moves)
    push_rate = early_pawn_pushes / max(1, total)
    queen_keep_rate = 1.0 - (early_queen_trades / max(1, total))

    aggression = int(max(15, min(98, (cap_rate * 200) + (chk_rate * 350) + (push_rate * 12) + (queen_keep_rate * 20))))
    tactical = int(max(20, min(95, 50 + (chk_rate * 250) + (cap_rate * 100) - (short_losses / max(1, total)) * 80)))
    opening_solidity = int(max(15, min(98, 85 - (short_losses / max(1, total)) * 180)))
    endgame_skill = int(max(20, min(95, (long_wins / max(1, long_games)) * 100 if long_games >= 3 else 52)))
    time_mgmt = int(max(15, min(98, 92 - (timeouts / max(1, total)) * 220)))

    def format_openings(op_dict):
        lst = []
        for name, st in op_dict.items():
            wr = round((st["w"] + 0.5 * st["d"]) / st["g"] * 100, 1)
            lst.append({"name": name, "games": st["g"], "w": st["w"], "l": st["l"], "d": st["d"], "winrate": wr})
        lst.sort(key=lambda x: x["games"], reverse=True)
        return lst

    fav_white = format_openings(openings_white)[:6]
    fav_black = format_openings(openings_black)[:6]

    all_ops = format_openings(openings_white) + format_openings(openings_black)
    nemesis = [op for op in all_ops if op["games"] >= 2 and op["winrate"] < 48.0]
    nemesis.sort(key=lambda x: (x["winrate"], -x["games"]))
    nemesis = nemesis[:5]

    ratings = {
        "rapid": stats_info.get("chess_rapid", {}).get("last", {}).get("rating"),
        "blitz": stats_info.get("chess_blitz", {}).get("last", {}).get("rating"),
        "bullet": stats_info.get("chess_bullet", {}).get("last", {}).get("rating"),
        "daily": stats_info.get("chess_daily", {}).get("last", {}).get("rating"),
    }
    valid_ratings = [v for v in ratings.values() if isinstance(v, int)]
    est_rating = max(valid_ratings) if valid_ratings else 1200

    adaptation_rules = []
    if nemesis:
        adaptation_rules.append(
            f"Explotar punto débil: Tienes solo un {nemesis[0]['winrate']}% en '{nemesis[0]['name']}'. El bot buscará esa estructura."
        )
    if aggression >= 65:
        adaptation_rules.append(
            "Estilo detectado Agresivo: El bot alternará entre copiarte con contraataques agudos y usar profilaxis sólida para frustrar tus ataques."
        )
    else:
        adaptation_rules.append(
            "Estilo detectado Posicional/Tranquilo: El bot inyectará tensión táctica temprana para sacarte de tu zona de confort."
        )
    if endgame_skill < 50:
        adaptation_rules.append(
            f"Debilidad en finales ({endgame_skill}/100): Si la posición está igualada, el bot priorizará cambiar damas y llevarte a un final técnico."
        )
    if opening_solidity < 65:
        adaptation_rules.append(
            "Vulnerabilidad temprana: El bot elegirá variantes afiladas en las primeras 12 jugadas donde sueles cometer imprecisiones."
        )
    if time_mgmt < 65:
        adaptation_rules.append(
            "Presión de tiempo: Generará posiciones con muchas capturas posibles y cálculo complejo."
        )
    adaptation_rules.append(
        f"Base de copia activa: Aprendidas {len(player_moves)} posiciones tuyas para imitar tus esquemas favoritos y revertirlos."
    )

    profile = {
        "username": player_info.get("username", username),
        "avatar": player_info.get("avatar", ""),
        "url": player_info.get("url", f"https://www.chess.com/member/{username}"),
        "ratings": ratings,
        "estimated_elo": est_rating,
        "summary": {
            "total_games": total,
            "wins": wins,
            "losses": losses,
            "draws": draws,
            "winrate": round((wins + 0.5 * draws) / total * 100, 1),
            "white": white_stats,
            "black": black_stats,
            "avg_moves": round(total_plies_sum / max(1, total) / 2, 1),
        },
        "style": {
            "aggression": aggression,
            "tactical": tactical,
            "opening": opening_solidity,
            "endgame": endgame_skill,
            "time_mgmt": time_mgmt,
        },
        "stockfish_stats": {
            "analyzed_count": 0,
            "avg_accuracy": None,
            "avg_acpl": None,
            "blunders_per_game": None,
            "mistakes_per_game": None,
        },
        "openings_white": fav_white,
        "openings_black": fav_black,
        "nemesis_openings": nemesis,
        "adaptation_rules": adaptation_rules,
        "player_moves": {k: dict(v) for k, v in player_moves.items()},
        "opponent_moves": {k: dict(v) for k, v in opponent_moves.items()},
        "deep_stats": {},
        "games": parsed_games,
        "updated_at": int(time.time()),
    }
    return profile


# ---------------------------------------------------------
# Listado de perfiles (para elegir a quién imita el bot)
# ---------------------------------------------------------
profiles_cache = {"data": None, "time": 0.0}


def invalidate_profiles_cache():
    profiles_cache["data"] = None
    profiles_cache["time"] = 0.0


def list_profiles():
    """Devuelve un resumen ligero de todos los perfiles guardados."""
    now = time.time()
    if profiles_cache["data"] is not None and (now - profiles_cache["time"]) < 30:
        return profiles_cache["data"]

    cfg = load_config()
    last = (cfg.get("last_username") or "").lower()
    items = []
    try:
        files = os.listdir(DATA_DIR)
    except Exception:
        files = []

    for name in files:
        if not (name.startswith("profile_") and name.endswith(".json")):
            continue
        try:
            with open(os.path.join(DATA_DIR, name), "r", encoding="utf-8") as f:
                prof = json.load(f)
        except Exception:
            continue
        if not isinstance(prof, dict) or not prof.get("username"):
            continue
        games = prof.get("games", []) or []
        summary = prof.get("summary", {}) or {}
        deep = prof.get("deep_stats") or {}
        items.append({
            "username": prof.get("username", ""),
            "avatar": prof.get("avatar", ""),
            "url": prof.get("url", ""),
            "estimated_elo": prof.get("estimated_elo"),
            "ratings": prof.get("ratings", {}),
            "total_games": summary.get("total_games", len(games)),
            "winrate": summary.get("winrate"),
            "style": prof.get("style", {}),
            "stockfish_stats": prof.get("stockfish_stats", {}),
            "analyzed_count": sum(1 for g in games if g.get("analyzed")),
            "has_deep_stats": bool(deep.get("games")),
            "is_player": prof.get("username", "").lower() == last,
            "updated_at": prof.get("updated_at", 0),
        })

    items.sort(key=lambda p: (not p["is_player"], -(p["total_games"] or 0), p["username"].lower()))
    profiles_cache["data"] = items
    profiles_cache["time"] = now
    return items


def _light_profile(profile):
    """Perfil sin los mapas gigantes de jugadas ni los PGN, con contadores útiles."""
    if not profile:
        return None
    light = {
        k: v for k, v in profile.items()
        if k not in ("player_moves", "opponent_moves", "games")
    }
    player_moves = profile.get("player_moves", {}) or {}
    opponent_moves = profile.get("opponent_moves", {}) or {}
    games = profile.get("games", []) or []
    light["learned_positions"] = len(player_moves)
    light["learned_replies"] = sum(len(v) for v in player_moves.values())
    light["opponent_positions"] = len(opponent_moves)
    light["games_count"] = len(games)
    light["analyzed_count"] = sum(1 for g in games if g.get("analyzed"))
    return light


# ---------------------------------------------------------
# Bot Adaptativo y Espejo
# ---------------------------------------------------------
def choose_adaptive_move(board: chess.Board, profile: dict, mode: str, strength: str,
                         live_notes: dict, bot_cfg: dict = None, bot_profile: dict = None):
    """
    Devuelve un dict con la jugada elegida, evaluación, pensamiento y datos de calidad.
    mode: 'adaptive' | 'mirror' | 'counter' | 'ruthless'
    strength: 'match' | 'hard' | 'max'
    profile: perfil del humano (se usa para adaptarse y contraatacar).
    bot_profile: perfil que imita el bot (si se indica, sus jugadas y estilo mandan).
    """
    bot_cfg = bot_cfg or get_bot_config()
    fkey = fen_key(board)
    bot_color = board.turn
    thought_parts = []

    # El perfil imitado aporta las jugadas "favoritas"; el humano aporta sus debilidades.
    imitate = bot_profile or profile
    imitate_name = (imitate or {}).get("username", "") if bot_profile else ""

    think_time = clamp(bot_cfg.get("think_time", 0.4), 0.05, 5.0)
    if strength == "hard":
        think_time = min(5.0, think_time * 1.4)
    elif strength == "max":
        think_time = min(6.0, think_time * 2.2)
    multipv = int(clamp(bot_cfg.get("multipv", 5), 1, 8))

    sf_candidates = []
    used_stockfish = False
    with engine_lock:
        eng = get_engine()
        if eng is not None:
            try:
                configure_engine(eng, for_bot=True, bot_cfg=bot_cfg)
                infos = eng.analyse(board, chess.engine.Limit(time=think_time), multipv=multipv)
                if not isinstance(infos, list):
                    infos = [infos]
                for info in infos:
                    pv = info.get("pv", [])
                    if not pv:
                        continue
                    score = info.get("score")
                    if score is None:
                        continue
                    mv = pv[0]
                    sf_candidates.append({
                        "move": mv,
                        "pov_cp": score.pov(bot_color).score(mate_score=10000),
                        "white_cp": score.white().score(mate_score=10000),
                    })
                used_stockfish = len(sf_candidates) > 0
            except Exception:
                sf_candidates = []
            finally:
                configure_engine(eng, for_bot=False, bot_cfg=bot_cfg)

    if not sf_candidates:
        sf_candidates = fallback_multipv(board, top_n=max(3, multipv))

    best_cp = sf_candidates[0]["pov_cp"]
    best_move = sf_candidates[0]["move"]
    pos_eval_white = sf_candidates[0]["white_cp"]

    configured_drop = int(clamp(bot_cfg.get("max_cp_drop", 0), 0, 400))
    if configured_drop > 0:
        max_cp_drop = configured_drop
    elif mode == "ruthless" or strength == "max":
        max_cp_drop = 15
    elif strength == "hard":
        max_cp_drop = 45
    else:
        elo = (imitate or {}).get("estimated_elo", 1200)
        max_cp_drop = max(25, min(140, int((2200 - elo) * 0.08)))

    selected = None
    selected_reason = ""
    used_opening_dna = False

    # 1b. ADN de apertura: imita la primera jugada favorita del perfil copiado
    if bot_profile and mode != "ruthless":
        deep = (bot_profile or {}).get("deep_stats") or {}
        is_first_move = (
            (bot_color == chess.WHITE and board.ply() == 0)
            or (bot_color == chess.BLACK and board.ply() == 1)
        )
        if is_first_move:
            first_key = "first_moves_white" if bot_color == chess.WHITE else "first_moves_black"
            firsts = deep.get(first_key) or []
            if firsts and random.random() <= 0.8:
                for item in firsts[:3]:
                    san_first = item.get("san") or ""
                    try:
                        mv_first = board.parse_san(san_first)
                    except Exception:
                        continue
                    if mv_first not in board.legal_moves:
                        continue
                    cand_cp = next(
                        (c["pov_cp"] for c in sf_candidates if c["move"] == mv_first), None
                    )
                    if cand_cp is None or (best_cp - cand_cp) <= max_cp_drop + 90:
                        selected = mv_first
                        selected_reason = (
                            f"abro igual que {bot_profile.get('username', 'el perfil imitado')}: "
                            f"su primera jugada {san_first} "
                            f"({item.get('pct', 0)}% de sus partidas)"
                        )
                        used_opening_dna = True
                        break

    # 2. Comprobar memoria histórica (Aperturas / Copia / Némesis)
    if imitate and mode != "ruthless":
        p_moves = imitate.get("player_moves", {}).get(fkey, {})
        o_moves = (profile or {}).get("opponent_moves", {}).get(fkey, {})

        counter_chance = clamp(bot_cfg.get("counter_chance", 45), 0, 100) / 100.0
        mirror_chance = clamp(bot_cfg.get("mirror_chance", 35), 0, 100) / 100.0
        if mode == "counter":
            counter_chance = 1.0
        if mode == "mirror":
            mirror_chance = 1.0

        # A) Contraataque directo: jugada de oponentes donde el usuario pierde mucho
        if (mode in ("adaptive", "counter") and not used_opening_dna
                and o_moves and random.random() <= counter_chance):
            worst_for_user = []
            for uci, st in o_moves.items():
                if st.get("count", 0) >= 2:
                    user_score = (st["player_w"] + 0.5 * st["player_d"]) / st["count"]
                    if user_score <= 0.45:
                        worst_for_user.append((user_score, -st["count"], uci, st))
            worst_for_user.sort(key=lambda t: (t[0], t[1]))
            if worst_for_user:
                user_score, _, uci, st = worst_for_user[0]
                try:
                    mv = chess.Move.from_uci(uci)
                    if mv in board.legal_moves:
                        cand_cp = next((c["pov_cp"] for c in sf_candidates if c["move"] == mv), None)
                        if cand_cp is None or (best_cp - cand_cp) <= max_cp_drop + 45:
                            pct = round(user_score * 100)
                            selected = mv
                            selected_reason = (
                                f"Contraataque de historial: juego {st['san']}. En tus partidas solo "
                                f"puntuaste un {pct}% contra esta línea ({st['count']} veces)."
                            )
                except Exception:
                    pass

        # B) Modo Espejo / Copia: jugar la jugada favorita del propio usuario en esa posición
        if selected is None and mode in ("adaptive", "mirror") and p_moves and random.random() <= mirror_chance:
            fav_list = sorted(p_moves.items(), key=lambda kv: kv[1]["count"], reverse=True)
            for uci, st in fav_list[:3]:
                if st.get("count", 0) >= 2 or (mode == "mirror" and st.get("count", 0) >= 1):
                    try:
                        mv = chess.Move.from_uci(uci)
                        if mv in board.legal_moves:
                            cand_cp = next((c["pov_cp"] for c in sf_candidates if c["move"] == mv), None)
                            if cand_cp is None or (best_cp - cand_cp) <= max_cp_drop + 55:
                                selected = mv
                                if imitate_name:
                                    selected_reason = (
                                        f"Modo Espejo: repito la jugada favorita de {imitate_name} "
                                        f"({st['san']}), usada {st['count']} veces en su historial."
                                    )
                                else:
                                    selected_reason = (
                                        f"Modo Espejo: te copio tu propia jugada favorita ({st['san']}), "
                                        f"usada {st['count']} veces en tu historial."
                                    )
                                break
                    except Exception:
                        pass

    # 3. Evaluación Psicológica y Táctica sobre los candidatos MultiPV
    style = (profile or {}).get("style", {})
    sf_stats = (profile or {}).get("stockfish_stats", {})
    user_aggression = style.get("aggression", 50)
    user_endgame = style.get("endgame", 50)
    user_tactical = style.get("tactical", 50)
    live_aggression = live_notes.get("user_aggressive_moves", 0)
    do_simplify = bool(bot_cfg.get("simplify", True))
    do_complicate = bool(bot_cfg.get("complicate", True))
    do_prophylaxis = bool(bot_cfg.get("prophylaxis", True))
    randomness = clamp(bot_cfg.get("randomness", 6), 0, 60)

    if selected is None:
        viable = [c for c in sf_candidates if (best_cp - c["pov_cp"]) <= max_cp_drop]
        if not viable:
            viable = [sf_candidates[0]]

        best_scored = None
        best_reason = ""

        for c in viable:
            mv = c["move"]
            score = float(c["pov_cp"])
            reason_bits = []

            is_cap = board.is_capture(mv)
            cap_piece = board.piece_at(mv.to_square) if is_cap else None
            gives_chk = board.gives_check(mv)

            board.push(mv)
            opp_captures = sum(1 for om in board.legal_moves if board.is_capture(om))
            opp_checks = sum(1 for om in board.legal_moves if board.gives_check(om))
            board.pop()

            if mode == "mirror":
                if is_cap or gives_chk:
                    score += 12
                    reason_bits.append("mantengo tu ritmo activo")
                if mv.to_square in [chess.E4, chess.D4, chess.E5, chess.D5, chess.C4, chess.C5, chess.F4, chess.F5]:
                    score += 8
                if not reason_bits:
                    reason_bits.append("replico un esquema sólido similar a tu repertorio")

            elif mode in ("adaptive", "counter"):
                if do_simplify and user_endgame < 52 and cap_piece and cap_piece.piece_type == chess.QUEEN:
                    score += 42
                    reason_bits.append("cambio damas para llevarte a un final (tu punto más débil)")

                if do_complicate and (user_tactical < 60 or (sf_stats.get("blunders_per_game") or 0) >= 1.5):
                    complexity = (opp_captures * 5) + (opp_checks * 8) + (15 if gives_chk else 0)
                    if complexity > 12:
                        score += min(35, complexity)
                        reason_bits.append("complico la posición tácticamente para forzar errores de cálculo")

                if do_prophylaxis and (user_aggression >= 62 or live_aggression >= 3):
                    if not is_cap and not gives_chk and opp_checks == 0:
                        score += 18
                        reason_bits.append("detecto tu estilo agresivo; juego profilaxis sólida para frenar tu ataque")

                if not reason_bits:
                    reason_bits.append("mantengo ventaja práctica adaptada a tu perfil")

            else:
                reason_bits.append("jugada óptima de Stockfish sin concesiones")

            if mode != "ruthless" and strength == "match" and randomness > 0:
                score += random.uniform(-randomness, randomness)

            if best_scored is None or score > best_scored[0]:
                best_scored = (score, c)
                best_reason = "; ".join(reason_bits)

        selected = best_scored[1]["move"]
        selected_reason = best_reason

    # Variedad en aperturas: evita jugar siempre la misma primera jugada
    if (bot_cfg.get("openings_variety", True) and mode != "ruthless"
            and not used_opening_dna and len(board.move_stack) <= 2):
        if len(sf_candidates) > 1 and random.random() < 0.25:
            candidates = [c for c in sf_candidates if (best_cp - c["pov_cp"]) <= max_cp_drop]
            if len(candidates) > 1:
                pick = random.choice(candidates[1:])
                selected = pick["move"]
                selected_reason = "variedad de apertura: pruebo otro esquema igual de sólido"

    san_chosen = board.san(selected)
    is_best = selected == best_move
    prefix = "Stockfish" if used_stockfish else "Motor local"
    reason_text = selected_reason.rstrip(".")
    tag = f" · imita a {imitate_name}" if imitate_name else ""
    thought = f"[{prefix} · {mode.upper()}{tag}] Juego {san_chosen}: {reason_text}."

    chosen_white_cp = next(
        (c["white_cp"] for c in sf_candidates if c["move"] == selected),
        sf_candidates[0]["white_cp"],
    )

    return {
        "move": selected,
        "san": san_chosen,
        "eval_white": chosen_white_cp,
        "pos_eval_white": pos_eval_white,
        "best_san": board.san(best_move),
        "is_best": is_best,
        "thought": thought,
        "used_stockfish": used_stockfish,
        "mode": mode,
    }


# ---------------------------------------------------------
# Serialización del estado del tablero para el Frontend
# ---------------------------------------------------------
def serialize_board_state(board: chess.Board, extra=None):
    legal = []
    for mv in board.legal_moves:
        legal.append({
            "from": chess.square_name(mv.from_square),
            "to": chess.square_name(mv.to_square),
            "promotion": chess.piece_symbol(mv.promotion) if mv.promotion else None,
            "uci": mv.uci(),
            "san": board.san(mv),
        })

    start_counts = {chess.PAWN: 8, chess.KNIGHT: 2, chess.BISHOP: 2, chess.ROOK: 2, chess.QUEEN: 1}
    current = {chess.WHITE: defaultdict(int), chess.BLACK: defaultdict(int)}
    for sq, piece in board.piece_map().items():
        if piece.piece_type != chess.KING:
            current[piece.color][piece.piece_type] += 1

    captured_by_white = []
    captured_by_black = []
    mat_w = mat_b = 0
    vals = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9}

    for pt in [chess.QUEEN, chess.ROOK, chess.BISHOP, chess.KNIGHT, chess.PAWN]:
        sym = chess.piece_symbol(pt)
        missing_black = max(0, start_counts[pt] - current[chess.BLACK][pt])
        missing_white = max(0, start_counts[pt] - current[chess.WHITE][pt])
        captured_by_white.extend([f"b{sym.upper()}"] * missing_black)
        captured_by_black.extend([f"w{sym.upper()}"] * missing_white)
        mat_w += current[chess.WHITE][pt] * vals[pt]
        mat_b += current[chess.BLACK][pt] * vals[pt]

    in_check_sq = None
    if board.is_check():
        ksq = board.king(board.turn)
        if ksq is not None:
            in_check_sq = chess.square_name(ksq)

    outcome_info = None
    if board.is_game_over():
        res = board.outcome()
        winner = "draw"
        if res and res.winner == chess.WHITE:
            winner = "white"
        elif res and res.winner == chess.BLACK:
            winner = "black"
        outcome_info = {
            "winner": winner,
            "result": board.result(),
            "reason": res.termination.name if res else "GAME_OVER",
        }

    state = {
        "fen": board.fen(),
        "turn": "white" if board.turn == chess.WHITE else "black",
        "legal_moves": legal,
        "in_check_sq": in_check_sq,
        "is_game_over": board.is_game_over(),
        "outcome": outcome_info,
        "captured_by_white": captured_by_white,
        "captured_by_black": captured_by_black,
        "material_diff": mat_w - mat_b,
        "halfmove_clock": board.halfmove_clock,
        "fullmove_number": board.fullmove_number,
    }
    if extra:
        state.update(extra)
    return state


# Estado de la partida en vivo (en memoria local para desktop single-user)
def new_live_game():
    return {
        "board": chess.Board(),
        "player_color": "white",
        "mode": "adaptive",
        "strength": "match",
        "username": "",
        "bot_profile": "",
        "bot_vs_bot": False,
        "white_bot": "",
        "black_bot": "",
        "history": [],
        "live_notes": {"user_aggressive_moves": 0},
        "last_eval_cp": 20,
        "manual_result": None,
        "start_fen": chess.STARTING_FEN,
    }


live_game = new_live_game()


def apply_manual_result():
    """Devuelve el estado de fin de partida manual (rendición/tablas) si existe."""
    manual = live_game.get("manual_result")
    if not manual:
        return None
    return {
        "winner": manual["winner"],
        "result": manual["result"],
        "reason": manual["reason"],
    }


# ---------------------------------------------------------
# Rutas Flask
# ---------------------------------------------------------
@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/status", methods=["GET"])
def api_status():
    cfg = load_config()
    bot_cfg = get_bot_config(cfg)
    with engine_lock:
        eng = get_engine()
        sf_ok = eng is not None
        sf_name = ""
        if eng is not None:
            try:
                sf_name = (eng.id or {}).get("name", "") or ""
            except Exception:
                sf_name = ""
    sf_path = detect_stockfish_path()
    last_user = cfg.get("last_username", "")
    profile = load_profile(last_user) if last_user else None

    profile_light = _light_profile(profile) if profile else None

    state = serialize_board_state(live_game["board"], {
        "player_color": live_game["player_color"],
        "mode": live_game["mode"],
        "strength": live_game["strength"],
        "history": live_game["history"],
        "eval_cp": live_game["last_eval_cp"],
        "start_fen": live_game.get("start_fen", chess.STARTING_FEN),
        "bot_profile": live_game.get("bot_profile", ""),
        "bot_vs_bot": bool(live_game.get("bot_vs_bot")),
        "white_bot": live_game.get("white_bot", ""),
        "black_bot": live_game.get("black_bot", ""),
    })
    manual = apply_manual_result()
    if manual:
        state["is_game_over"] = True
        state["outcome"] = manual

    return jsonify({
        "app_version": APP_VERSION,
        "stockfish_connected": sf_ok,
        "stockfish_path": sf_path,
        "stockfish_name": sf_name,
        "last_username": last_user,
        "bot_profile": live_game.get("bot_profile", ""),
        "bot_config": bot_cfg,
        "profile": profile_light,
        "profiles": list_profiles(),
        "game": state,
    })


# ------------------------- Configuración -------------------------
@app.route("/api/config", methods=["GET"])
def api_config_get():
    cfg = load_config()
    return jsonify({
        "ok": True,
        "stockfish_path": cfg.get("stockfish_path", ""),
        "detected_path": detect_stockfish_path(),
        "bot": get_bot_config(cfg),
        "last_username": cfg.get("last_username", ""),
    })


@app.route("/api/config/bot", methods=["POST"])
def api_config_bot():
    data = request.get_json(force=True) or {}
    cfg = load_config()
    bot = get_bot_config(cfg)

    numeric = {
        "think_time": (0.05, 5.0),
        "multipv": (1, 8),
        "skill_level": (0, 20),
        "elo_limit": (1320, 3190),
        "threads": (0, 128),
        "hash_mb": (0, 4096),
        "max_cp_drop": (0, 400),
        "randomness": (0, 60),
        "mirror_chance": (0, 100),
        "counter_chance": (0, 100),
    }
    boolean = ["use_elo_limit", "complicate", "simplify", "prophylaxis",
               "openings_variety", "show_badges", "show_arrows", "sound", "coach"]

    for key, (low, high) in numeric.items():
        if key in data:
            try:
                value = float(data[key])
                if key in ("multipv", "skill_level", "elo_limit", "threads", "hash_mb", "max_cp_drop"):
                    value = int(value)
                bot[key] = max(low, min(high, value))
            except (TypeError, ValueError):
                pass
    for key in boolean:
        if key in data:
            bot[key] = bool(data[key])
    if "name" in data and str(data["name"]).strip():
        bot["name"] = str(data["name"]).strip()[:40]
    if "board_theme" in data:
        theme = str(data["board_theme"])
        if theme in ("green", "brown", "blue", "gray", "purple", "night"):
            bot["board_theme"] = theme

    cfg["bot"] = bot
    save_config(cfg)
    return jsonify({"ok": True, "bot": bot})


@app.route("/api/config/stockfish", methods=["POST"])
def api_config_stockfish():
    data = request.get_json(force=True)
    path = data.get("path", "").strip().strip('"')
    if not path or not os.path.isfile(path):
        return jsonify({"ok": False, "error": "El archivo indicado no existe en tu PC."}), 400
    cfg = load_config()
    cfg["stockfish_path"] = path
    save_config(cfg)
    close_engine()
    with engine_lock:
        eng = get_engine()
        if eng is None:
            return jsonify({"ok": False, "error": "No se pudo iniciar Stockfish con ese ejecutable."}), 400
    return jsonify({"ok": True, "stockfish_path": path})


# ------------------------- Chess.com -------------------------
class ChesscomError(Exception):
    """Error claro y visible al importar desde Chess.com."""


def _chesscom_get(url, headers, timeout=10, tries=3):
    """GET a Chess.com con reintentos cortos si la API limita o falla."""
    last_error = "sin respuesta"
    for attempt in range(tries):
        r = None
        try:
            r = requests.get(url, headers=headers, timeout=timeout)
        except requests.RequestException as e:
            last_error = f"Error de red: {e}"
        if r is not None:
            if r.status_code in (200, 404):
                return r
            last_error = f"Chess.com respondió {r.status_code}"
            if r.status_code != 429 and r.status_code < 500:
                return r
            if attempt < tries - 1:
                try:
                    wait = float(r.headers.get("Retry-After", "0") or 0)
                except (TypeError, ValueError):
                    wait = 0
                time.sleep(min(4.0, max(0.6, wait)))
        elif attempt < tries - 1:
            time.sleep(0.8)
    raise ChesscomError(
        f"{last_error}. Si es un límite temporal, espera un minuto y vuelve a intentarlo."
    )


@app.route("/api/chesscom/import", methods=["POST"])
def api_chesscom_import():
    data = request.get_json(force=True)
    username = data.get("username", "").strip()
    try:
        limit = int(data.get("limit", 60) or 60)
    except (TypeError, ValueError):
        limit = 60
    limit = max(10, min(250, limit))
    as_bot = bool(data.get("as_bot", False))

    if not username:
        return jsonify({"ok": False, "error": "Introduce un nombre de usuario de Chess.com."}), 400

    headers = {"User-Agent": USER_AGENT}
    try:
        r_prof = _chesscom_get(f"https://api.chess.com/pub/player/{username}", headers, timeout=10)
        if r_prof.status_code == 404:
            return jsonify({"ok": False, "error": f"El usuario '{username}' no existe en Chess.com."}), 404
        if r_prof.status_code != 200:
            return jsonify({
                "ok": False,
                "error": f"Chess.com no deja consultar ese perfil ahora mismo ({r_prof.status_code}).",
            }), 502
        player_info = r_prof.json()

        r_stats = _chesscom_get(f"https://api.chess.com/pub/player/{username}/stats", headers, timeout=10)
        stats_info = r_stats.json() if r_stats.status_code == 200 else {}

        r_arch = _chesscom_get(f"https://api.chess.com/pub/player/{username}/games/archives", headers, timeout=10)
        if r_arch.status_code != 200:
            return jsonify({"ok": False, "error": "No se pudieron obtener los archivos de partidas."}), 502
        archives = r_arch.json().get("archives", [])

        collected = []
        for url in reversed(archives):
            try:
                r_m = _chesscom_get(url, headers, timeout=15, tries=2)
            except ChesscomError:
                continue
            if r_m.status_code == 200:
                games_month = r_m.json().get("games", [])
                for g in reversed(games_month):
                    if g.get("rules") == "chess" and "pgn" in g:
                        collected.append(g)
                        if len(collected) >= limit:
                            break
            if len(collected) >= limit:
                break

        if not collected:
            return jsonify({"ok": False, "error": "Este usuario no tiene partidas estándar recientes."}), 404

        profile = build_profile_from_games(username, collected, player_info, stats_info)
        profile["deep_stats"] = compute_deep_stats(profile)
        save_profile(username, profile)
        invalidate_profiles_cache()

        cfg = load_config()
        if not as_bot:
            cfg["last_username"] = username
            save_config(cfg)
            live_game["username"] = username
        profile_light = _light_profile(profile)
        return jsonify({
            "ok": True,
            "profile": profile_light,
            "as_bot": as_bot,
            "last_username": cfg.get("last_username", ""),
            "profiles": list_profiles(),
        })

    except ChesscomError as e:
        return jsonify({"ok": False, "error": str(e)}), 502
    except requests.RequestException as e:
        return jsonify({"ok": False, "error": f"Error de red conectando a Chess.com: {e}"}), 502
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/profiles", methods=["GET"])
def api_profiles():
    cfg = load_config()
    return jsonify({
        "ok": True,
        "profiles": list_profiles(),
        "last_username": cfg.get("last_username", ""),
    })


@app.route("/api/profile/<username>", methods=["GET"])
def api_profile_detail(username):
    profile = load_profile(username)
    if not profile:
        return jsonify({"ok": False, "error": "No existe ese perfil."}), 404
    ensure_deep_stats(username, profile)
    return jsonify({"ok": True, "profile": _light_profile(profile)})


@app.route("/api/profile/delete", methods=["POST"])
def api_profile_delete():
    data = request.get_json(force=True) or {}
    username = data.get("username", "").strip()
    if not username:
        return jsonify({"ok": False, "error": "Usuario no indicado."}), 400
    path = profile_path_for(username)
    try:
        if os.path.exists(path):
            os.remove(path)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500
    invalidate_profiles_cache()
    cfg = load_config()
    if cfg.get("last_username", "").lower() == username.lower():
        cfg["last_username"] = ""
        save_config(cfg)
    if (live_game.get("bot_profile") or "").lower() == username.lower():
        live_game["bot_profile"] = ""
    return jsonify({"ok": True, "profiles": list_profiles()})


# ------------------------- Partida en vivo -------------------------
@app.route("/api/game/new", methods=["POST"])
def api_game_new():
    data = request.get_json(force=True) or {}
    player_color = data.get("player_color", "white")
    if player_color == "random":
        player_color = random.choice(["white", "black"])
    mode = data.get("mode", "adaptive")
    strength = data.get("strength", "match")
    username = data.get("username") or load_config().get("last_username", "")
    bot_profile_name = (data.get("bot_profile") or "").strip()
    fen = (data.get("fen") or "").strip()

    board = chess.Board()
    start_fen = chess.STARTING_FEN
    if fen:
        try:
            board = chess.Board(fen)
            start_fen = board.fen()
        except Exception:
            return jsonify({"ok": False, "error": "FEN inválido."}), 400
        if not board.is_valid():
            return jsonify({"ok": False, "error": "La posición del FEN no es legal."}), 400
        player_color = "white" if board.turn == chess.WHITE else "black"

    bot_profile = None
    if bot_profile_name:
        bot_profile = load_profile(bot_profile_name)
        if not bot_profile:
            return jsonify({
                "ok": False,
                "error": f"No existe el perfil '{bot_profile_name}'. Impórtalo primero.",
            }), 404
        ensure_deep_stats(bot_profile.get("username", bot_profile_name), bot_profile)

    live_game.update({
        "board": board,
        "player_color": player_color,
        "mode": mode,
        "strength": strength,
        "username": username,
        "bot_profile": bot_profile.get("username", "") if bot_profile else "",
        "bot_vs_bot": False,
        "white_bot": "",
        "black_bot": "",
        "history": [],
        "live_notes": {"user_aggressive_moves": 0},
        "last_eval_cp": 20,
        "manual_result": None,
        "start_fen": start_fen,
    })

    bot_cfg = get_bot_config()
    bot_name = bot_cfg.get("name", "ChessMirror Bot")
    bot_thought = "Listo para jugar. Analizaré cada jugada tuya en tiempo real."
    profile = load_profile(username) if username else None
    if profile:
        bot_thought = (
            f"Perfil de {profile['username']} cargado "
            f"({profile['summary']['total_games']} partidas). Modo '{mode}' activo."
        )
    if bot_profile:
        bot_name = bot_profile.get("username", bot_name)
        bot_thought = (
            f"Bot imitando a {bot_name} "
            f"({bot_profile.get('summary', {}).get('total_games', 0)} partidas). "
            f"Modo '{mode}' activo."
        )

    # Si el bot mueve primero (jugador con negras o FEN con turno blanco)
    if live_game["board"].turn == chess.WHITE and player_color == "black":
        chosen = choose_adaptive_move(
            live_game["board"], profile, mode, strength, live_game["live_notes"], bot_cfg,
            bot_profile=bot_profile,
        )
        mv = chosen["move"]
        live_game["board"].push(mv)
        live_game["last_eval_cp"] = chosen["eval_white"]
        live_game["history"].append({
            "ply": 1,
            "san": chosen["san"],
            "uci": mv.uci(),
            "from": chess.square_name(mv.from_square),
            "to": chess.square_name(mv.to_square),
            "fen": live_game["board"].fen(),
            "eval_cp": chosen["eval_white"],
            "badge": "best" if chosen["is_best"] else "excellent",
            "cp_loss": 0,
            "best_san": chosen["best_san"],
            "is_user": False,
        })
        bot_thought = chosen["thought"]

    state = serialize_board_state(live_game["board"], {
        "player_color": live_game["player_color"],
        "mode": live_game["mode"],
        "strength": live_game["strength"],
        "history": live_game["history"],
        "eval_cp": live_game["last_eval_cp"],
        "start_fen": live_game["start_fen"],
        "bot_thought": bot_thought,
        "bot_profile": live_game.get("bot_profile", ""),
        "bot_name": bot_name,
        "bot_vs_bot": False,
        "white_bot": "",
        "black_bot": "",
    })
    return jsonify(state)


@app.route("/api/game/move", methods=["POST"])
def api_game_move():
    data = request.get_json(force=True) or {}
    uci = data.get("uci", "")
    mode = data.get("mode", live_game["mode"])
    strength = data.get("strength", live_game["strength"])
    coach = bool(data.get("coach", get_bot_config().get("coach", True)))
    live_game["mode"] = mode
    live_game["strength"] = strength

    board = live_game["board"]
    if live_game.get("bot_vs_bot"):
        return jsonify({
            "ok": False,
            "error": "Hay un combate entre bots en marcha. Detén el combate para mover tú.",
        }), 400
    manual = apply_manual_result()
    if board.is_game_over() or manual:
        return jsonify({"ok": False, "error": "La partida ya ha terminado."}), 400

    try:
        move = chess.Move.from_uci(uci)
    except Exception:
        return jsonify({"ok": False, "error": "Jugada inválida."}), 400

    if move not in board.legal_moves:
        return jsonify({"ok": False, "error": "Jugada ilegal."}), 400

    bot_cfg = get_bot_config()
    username = live_game["username"] or load_config().get("last_username", "")
    profile = load_profile(username) if username else None
    bot_profile_name = live_game.get("bot_profile", "")
    bot_profile = load_profile(bot_profile_name) if bot_profile_name else None

    # --- Calidad de la jugada del usuario (análisis previo rápido) ---
    pre = None
    if coach:
        with engine_lock:
            eng = get_engine()
            if eng is not None:
                try:
                    configure_engine(eng, for_bot=False, bot_cfg=bot_cfg)
                    infos = eng.analyse(
                        board, chess.engine.Limit(time=min(0.25, max(0.08, bot_cfg.get("think_time", 0.4)))), multipv=2
                    )
                    pre = summarize_infos(infos, board)
                except Exception:
                    pre = None

    mover = board.turn
    user_before_cp = pre["best_cp"] if pre else live_game["last_eval_cp"]
    user_before_pov = user_before_cp if mover == chess.WHITE else -user_before_cp
    user_win_before = cp_to_win_pct(user_before_pov)
    user_best_uci = pre["best_uci"] if pre else None
    user_best_san = None
    if user_best_uci:
        try:
            bm = chess.Move.from_uci(user_best_uci)
            if bm in board.legal_moves:
                user_best_san = board.san(bm)
        except Exception:
            user_best_san = None

    user_sacrifice = is_sacrifice(board, move)
    if board.is_capture(move) or board.gives_check(move):
        live_game["live_notes"]["user_aggressive_moves"] += 1

    san_user = board.san(move)
    board.push(move)
    game_finished = board.is_game_over()

    # --- Respuesta del bot ---
    bot_chosen = None
    if game_finished:
        if board.is_checkmate():
            user_after_cp = 10000 if mover == chess.WHITE else -10000
        else:
            user_after_cp = 0
    else:
        bot_chosen = choose_adaptive_move(
            board, profile, mode, strength, live_game["live_notes"], bot_cfg,
            bot_profile=bot_profile,
        )
        user_after_cp = bot_chosen["pos_eval_white"]

    user_after_pov = user_after_cp if mover == chess.WHITE else -user_after_cp
    user_cp_loss = max(0.0, user_before_pov - user_after_pov)
    user_win_loss = max(0.0, user_win_before - cp_to_win_pct(user_after_pov))
    user_badge = None
    if coach and pre:
        user_badge = classify_move(
            user_cp_loss, user_win_loss,
            is_best=(user_best_uci == move.uci()),
            only_move=(pre["second_cp"] is not None and abs(pre["second_cp"] - user_before_cp) >= 120),
            sacrifice=user_sacrifice,
            eval_after_pov=user_after_pov,
            missed_mate=(user_before_pov >= 9000 and user_after_pov < 9000),
            was_winning=user_before_pov >= 300,
        )

    live_game["history"].append({
        "ply": len(live_game["history"]) + 1,
        "san": san_user,
        "uci": move.uci(),
        "from": chess.square_name(move.from_square),
        "to": chess.square_name(move.to_square),
        "fen": board.fen(),
        "eval_cp": user_after_cp,
        "badge": user_badge,
        "cp_loss": round(user_cp_loss, 1),
        "best_san": user_best_san or san_user,
        "best_uci": user_best_uci,
        "accuracy": round(move_accuracy_from_win(
            user_win_before, cp_to_win_pct(user_after_pov)
        ), 1),
        "is_user": True,
    })

    bot_thought = "Partida finalizada."
    if bot_chosen is not None:
        mv_bot = bot_chosen["move"]
        board.push(mv_bot)
        live_game["last_eval_cp"] = bot_chosen["eval_white"]
        bot_before_pov = (bot_chosen["pos_eval_white"] if mover == chess.BLACK else -bot_chosen["pos_eval_white"])
        bot_after_pov = (bot_chosen["eval_white"] if mover == chess.BLACK else -bot_chosen["eval_white"])
        bot_cp_loss = max(0.0, bot_before_pov - bot_after_pov)
        bot_win_loss = max(0.0, cp_to_win_pct(bot_before_pov) - cp_to_win_pct(bot_after_pov))
        bot_badge = classify_move(
            bot_cp_loss, bot_win_loss,
            is_best=bot_chosen["is_best"],
            only_move=False,
            sacrifice=False,
            eval_after_pov=bot_after_pov,
            missed_mate=False,
            was_winning=bot_before_pov >= 300,
        )
        live_game["history"].append({
            "ply": len(live_game["history"]) + 1,
            "san": bot_chosen["san"],
            "uci": mv_bot.uci(),
            "from": chess.square_name(mv_bot.from_square),
            "to": chess.square_name(mv_bot.to_square),
            "fen": board.fen(),
            "eval_cp": bot_chosen["eval_white"],
            "badge": bot_badge,
            "cp_loss": round(bot_cp_loss, 1),
            "best_san": bot_chosen["best_san"],
            "accuracy": round(move_accuracy_from_win(
                cp_to_win_pct(bot_before_pov), cp_to_win_pct(bot_after_pov)
            ), 1),
            "is_user": False,
        })
        bot_thought = bot_chosen["thought"]

    state = serialize_board_state(board, {
        "ok": True,
        "player_color": live_game["player_color"],
        "mode": live_game["mode"],
        "strength": live_game["strength"],
        "history": live_game["history"],
        "eval_cp": live_game["last_eval_cp"],
        "start_fen": live_game["start_fen"],
        "bot_thought": bot_thought,
        "user_badge": user_badge,
        "user_cp_loss": round(user_cp_loss, 1),
        "user_best_san": user_best_san,
        "bot_profile": live_game.get("bot_profile", ""),
        "bot_name": (bot_profile.get("username") if bot_profile else bot_cfg.get("name", "ChessMirror Bot")),
    })
    return jsonify(state)


@app.route("/api/game/undo", methods=["POST"])
def api_game_undo():
    if live_game.get("bot_vs_bot"):
        return jsonify({
            "ok": False,
            "error": "Detén primero el combate entre bots para deshacer jugadas.",
        }), 400
    data = request.get_json(force=True) or {}
    plies = int(clamp(data.get("plies", 2), 1, 20))
    hist = live_game["history"]
    if not hist:
        return jsonify({"ok": False, "error": "No hay jugadas que deshacer."}), 400

    target = max(0, len(hist) - plies)
    if live_game["player_color"] == "black":
        target = max(1, target)

    board = chess.Board(live_game.get("start_fen", chess.STARTING_FEN))
    for item in hist[:target]:
        try:
            board.push(chess.Move.from_uci(item["uci"]))
        except Exception:
            break
    live_game["board"] = board
    live_game["history"] = hist[:target]
    live_game["manual_result"] = None
    live_game["last_eval_cp"] = hist[target - 1].get("eval_cp", 20) if target > 0 else 20

    return jsonify(serialize_board_state(board, {
        "ok": True,
        "player_color": live_game["player_color"],
        "mode": live_game["mode"],
        "strength": live_game["strength"],
        "history": live_game["history"],
        "eval_cp": live_game["last_eval_cp"],
        "start_fen": live_game["start_fen"],
        "bot_thought": "Jugada deshecha. Turno de nuevo para ti.",
        "bot_profile": live_game.get("bot_profile", ""),
        "bot_name": live_game.get("bot_profile") or get_bot_config().get("name", "ChessMirror Bot"),
    }))


@app.route("/api/game/resign", methods=["POST"])
def api_game_resign():
    if live_game.get("bot_vs_bot"):
        return jsonify({
            "ok": False,
            "error": "Estás viendo un combate entre bots. Detenlo primero si quieres rendirte o acordar tablas.",
        }), 400
    data = request.get_json(force=True) or {}
    reason = data.get("reason", "resign")
    player = live_game["player_color"]
    if reason == "draw":
        live_game["manual_result"] = {"winner": "draw", "result": "1/2-1/2", "reason": "TABLAS_ACORDADAS"}
    else:
        if player == "white":
            live_game["manual_result"] = {"winner": "black", "result": "0-1", "reason": "RENDICION"}
        else:
            live_game["manual_result"] = {"winner": "white", "result": "1-0", "reason": "RENDICION"}
    state = serialize_board_state(live_game["board"], {
        "ok": True,
        "player_color": live_game["player_color"],
        "mode": live_game["mode"],
        "strength": live_game["strength"],
        "history": live_game["history"],
        "eval_cp": live_game["last_eval_cp"],
        "start_fen": live_game["start_fen"],
        "bot_thought": "Partida terminada manualmente.",
    })
    state["is_game_over"] = True
    state["outcome"] = apply_manual_result()
    return jsonify(state)


@app.route("/api/game/pgn", methods=["GET"])
def api_game_pgn():
    game = chess.pgn.Game()
    node = game
    b = chess.Board(live_game.get("start_fen", chess.STARTING_FEN))
    for item in live_game["history"]:
        mv = chess.Move.from_uci(item["uci"])
        node = node.add_variation(mv)
        b.push(mv)
    user_name = live_game["username"] or "Jugador"
    white_bot = live_game.get("white_bot") or ""
    black_bot = live_game.get("black_bot") or ""
    if white_bot and black_bot:
        game.headers["White"] = white_bot
        game.headers["Black"] = black_bot
    else:
        bot_name = live_game.get("bot_profile") or get_bot_config().get("name", "ChessMirror Bot")
        game.headers["White"] = user_name if live_game["player_color"] == "white" else bot_name
        game.headers["Black"] = bot_name if live_game["player_color"] == "white" else user_name
    manual = apply_manual_result()
    if manual:
        game.headers["Result"] = manual["result"]
    else:
        game.headers["Result"] = b.result() if b.is_game_over() else "*"
    game.headers["Event"] = "ChessMirror AI · Combate de bots" if (white_bot and black_bot) else "ChessMirror AI"
    return jsonify({"pgn": str(game)})


# ------------------------- Combate entre dos bots -------------------------
botfight_lock = threading.Lock()


def _botfight_state(extra=None):
    """Estado del tablero con los nombres de los dos bots del combate."""
    board = live_game["board"]
    white_bot = live_game.get("white_bot", "")
    black_bot = live_game.get("black_bot", "")
    state = serialize_board_state(board, {
        "player_color": live_game["player_color"],
        "mode": live_game["mode"],
        "strength": live_game["strength"],
        "history": live_game["history"],
        "eval_cp": live_game["last_eval_cp"],
        "start_fen": live_game.get("start_fen", chess.STARTING_FEN),
        "bot_profile": "",
        "bot_vs_bot": bool(live_game.get("bot_vs_bot")),
        "white_bot": white_bot,
        "black_bot": black_bot,
        "bot_name": white_bot or black_bot or get_bot_config().get("name", "ChessMirror Bot"),
    })
    manual = apply_manual_result()
    if manual:
        state["is_game_over"] = True
        state["outcome"] = manual
    if extra:
        state.update(extra)
    return state


@app.route("/api/botfight/start", methods=["POST"])
def api_botfight_start():
    data = request.get_json(force=True) or {}
    white = (data.get("white") or "").strip()
    black = (data.get("black") or "").strip()
    mode = data.get("mode") or "adaptive"
    strength = data.get("strength") or "match"

    if not white or not black:
        return jsonify({"ok": False, "error": "Elige un perfil para las blancas y otro para las negras."}), 400
    if white.lower() == black.lower():
        return jsonify({"ok": False, "error": "Elige dos perfiles distintos para que haya combate."}), 400

    prof_white = load_profile(white)
    prof_black = load_profile(black)
    missing = [n for n, p in ((white, prof_white), (black, prof_black)) if not p]
    if missing:
        return jsonify({
            "ok": False,
            "error": f"No existe el perfil '{missing[0]}'. Impórtalo primero.",
        }), 404

    # Aseguramos los datos profundos (aperturas, primeras jugadas...) antes del combate.
    ensure_deep_stats(prof_white.get("username", white), prof_white)
    ensure_deep_stats(prof_black.get("username", black), prof_black)

    white_name = prof_white.get("username", white)
    black_name = prof_black.get("username", black)

    with botfight_lock:
        live_game.update({
            "board": chess.Board(),
            "player_color": "white",
            "mode": mode,
            "strength": strength,
            "username": "",
            "bot_profile": "",
            "bot_vs_bot": True,
            "white_bot": white_name,
            "black_bot": black_name,
            "history": [],
            "live_notes": {"user_aggressive_moves": 0},
            "last_eval_cp": 20,
            "manual_result": None,
            "start_fen": chess.STARTING_FEN,
        })
        return jsonify(_botfight_state({
            "ok": True,
            "thought": (
                f"¡Comienza el combate! {white_name} (blancas) contra "
                f"{black_name} (negras). Cada uno imita su propio estilo."
            ),
        }))


@app.route("/api/botfight/step", methods=["POST"])
def api_botfight_step():
    with botfight_lock:
        if not live_game.get("bot_vs_bot"):
            return jsonify({"ok": False, "error": "No hay ningún combate entre bots activo."}), 400

        board = live_game["board"]
        if board.is_game_over() or apply_manual_result():
            return jsonify(_botfight_state({
                "ok": True,
                "thought": "La partida ya ha terminado.",
            }))

        white_name = live_game.get("white_bot", "")
        black_name = live_game.get("black_bot", "")
        mover = board.turn
        own_name = white_name if mover == chess.WHITE else black_name
        rival_name = black_name if mover == chess.WHITE else white_name
        own_profile = load_profile(own_name)
        rival_profile = load_profile(rival_name)
        if not own_profile or not rival_profile:
            return jsonify({
                "ok": False,
                "error": "Se ha perdido algún perfil del combate. Vuelve a importarlo.",
            }), 404

        bot_cfg = get_bot_config()
        chosen = choose_adaptive_move(
            board, rival_profile, live_game["mode"], live_game["strength"],
            live_game["live_notes"], bot_cfg, bot_profile=own_profile,
        )
        mv = chosen["move"]
        san = chosen["san"]

        # Calidad de la jugada de este bot, desde su propio punto de vista.
        before_pov = chosen["pos_eval_white"] if mover == chess.WHITE else -chosen["pos_eval_white"]
        after_pov = chosen["eval_white"] if mover == chess.WHITE else -chosen["eval_white"]
        cp_loss = max(0.0, before_pov - after_pov)
        win_loss = max(0.0, cp_to_win_pct(before_pov) - cp_to_win_pct(after_pov))
        badge = classify_move(
            cp_loss, win_loss,
            is_best=chosen["is_best"],
            only_move=False,
            sacrifice=False,
            eval_after_pov=after_pov,
            missed_mate=False,
            was_winning=before_pov >= 300,
        )

        board.push(mv)
        live_game["last_eval_cp"] = chosen["eval_white"]
        acc = round(move_accuracy_from_win(
            cp_to_win_pct(before_pov), cp_to_win_pct(after_pov)
        ), 1)
        color_name = "white" if mover == chess.WHITE else "black"
        live_game["history"].append({
            "ply": len(live_game["history"]) + 1,
            "san": san,
            "uci": mv.uci(),
            "from": chess.square_name(mv.from_square),
            "to": chess.square_name(mv.to_square),
            "fen": board.fen(),
            "eval_cp": chosen["eval_white"],
            "badge": badge,
            "cp_loss": round(cp_loss, 1),
            "best_san": chosen["best_san"],
            "accuracy": acc,
            "is_user": False,
            "by": color_name,
            "by_name": own_name,
        })

        thought = f"{own_name} ({'blancas' if mover == chess.WHITE else 'negras'}): {chosen['thought']}"
        return jsonify(_botfight_state({
            "ok": True,
            "thought": thought,
            "last_move": {
                "san": san,
                "uci": mv.uci(),
                "from": chess.square_name(mv.from_square),
                "to": chess.square_name(mv.to_square),
                "badge": badge,
                "cp_loss": round(cp_loss, 1),
                "accuracy": acc,
                "best_san": chosen["best_san"],
                "by": color_name,
                "by_name": own_name,
            },
        }))


@app.route("/api/botfight/stop", methods=["POST"])
def api_botfight_stop():
    with botfight_lock:
        live_game["bot_vs_bot"] = False
        return jsonify(_botfight_state({
            "ok": True,
            "thought": "Combate detenido. Ahora puedes mover tú desde esta posición.",
        }))


@app.route("/api/game/fen", methods=["POST"])
def api_game_fen():
    data = request.get_json(force=True) or {}
    fen = (data.get("fen") or "").strip()
    if not fen:
        return jsonify({"ok": False, "error": "FEN vacío."}), 400
    try:
        board = chess.Board(fen)
    except Exception:
        return jsonify({"ok": False, "error": "FEN inválido."}), 400
    return jsonify({"ok": True, "fen": board.fen(), "turn": "white" if board.turn else "black"})


# ------------------------- Evaluación / Pista -------------------------
@app.route("/api/eval", methods=["POST"])
def api_eval():
    data = request.get_json(force=True) or {}
    fen = data.get("fen") or chess.STARTING_FEN
    multipv = int(clamp(data.get("multipv", 3), 1, 5))
    secs = clamp(data.get("time", 0.4), 0.05, 5.0)
    try:
        board = chess.Board(fen)
    except Exception:
        return jsonify({"ok": False, "error": "FEN inválido."}), 400
    if board.is_game_over():
        return jsonify({
            "ok": True,
            "eval_cp": 10000 if board.is_checkmate() else 0,
            "best_uci": None,
            "best_san": None,
            "lines": [],
            "turn": "white" if board.turn == chess.WHITE else "black",
            "game_over": True,
        })

    with engine_lock:
        eng = get_engine()
        if eng is None:
            return jsonify({
                "ok": False,
                "error": "Stockfish no está configurado. Ve a Ajustes para indicar su ruta.",
            }), 400
        configure_engine(eng, for_bot=False)
        infos = eng.analyse(board, chess.engine.Limit(time=secs), multipv=multipv)

    summary = summarize_infos(infos, board)
    lines = []
    for line in summary["lines"]:
        tmp = board.copy()
        sans = []
        for mv in line["pv"][:8]:
            try:
                sans.append(tmp.san(mv))
                tmp.push(mv)
            except Exception:
                break
        lines.append({
            "uci": line["uci"],
            "san": sans[0] if sans else "",
            "cp": line["cp"],
            "mate": line["mate"],
            "depth": line["depth"],
            "pv_san": " ".join(sans),
        })

    best_san = lines[0]["san"] if lines else None
    return jsonify({
        "ok": True,
        "fen": board.fen(),
        "turn": "white" if board.turn == chess.WHITE else "black",
        "eval_cp": summary["best_cp"],
        "best_uci": summary["best_uci"],
        "best_san": best_san,
        "lines": lines,
    })


# ------------------------- Análisis de partidas -------------------------
@app.route("/api/analyze/start", methods=["POST"])
def api_analyze_start():
    data = request.get_json(force=True) or {}
    pgn_text = data.get("pgn", "")
    if not pgn_text.strip():
        return jsonify({"ok": False, "error": "No hay PGN que analizar."}), 400
    speed = clamp(data.get("time_per_move", 0.15), 0.03, 2.0)
    username = data.get("username") or load_config().get("last_username", "")
    game_id = data.get("game_id")

    with engine_lock:
        if get_engine() is None:
            return jsonify({
                "ok": False,
                "error": "Stockfish no está configurado. Descarga Stockfish y ponlo en la "
                         "carpeta del programa o configura su ruta en Ajustes.",
            }), 400

    _cleanup_jobs()
    job_id = uuid.uuid4().hex
    with analysis_jobs_lock:
        analysis_jobs[job_id] = {
            "state": "running",
            "progress": 0,
            "done": 0,
            "total": 0,
            "error": None,
            "result": None,
            "created": time.time(),
        }
    threading.Thread(
        target=_run_analysis_job,
        args=(job_id, pgn_text, speed, username, game_id),
        daemon=True,
    ).start()
    return jsonify({"ok": True, "job_id": job_id})


@app.route("/api/analyze/status/<job_id>", methods=["GET"])
def api_analyze_status(job_id):
    with analysis_jobs_lock:
        job = analysis_jobs.get(job_id)
        if job is None:
            return jsonify({"ok": False, "error": "Trabajo de análisis no encontrado."}), 404
        payload = {
            "ok": True,
            "state": job["state"],
            "progress": job["progress"],
            "done": job["done"],
            "total": job["total"],
            "error": job["error"],
        }
        if job["state"] == "done":
            payload["result"] = job["result"]
        return jsonify(payload)


# ------------------------- Análisis masivo del perfil -------------------------
@app.route("/api/analyze/bulk_start", methods=["POST"])
def api_analyze_bulk_start():
    data = request.get_json(force=True) or {}
    username = (data.get("username") or load_config().get("last_username", "")).strip()
    if not username:
        return jsonify({"ok": False, "error": "Importa primero tu perfil de Chess.com."}), 400
    profile = load_profile(username)
    if not profile or not profile.get("games"):
        return jsonify({"ok": False, "error": "No hay partidas importadas para ese usuario."}), 404

    speed = clamp(data.get("time_per_move", 0.05), 0.03, 0.5)
    only_pending = bool(data.get("only_pending", True))

    with engine_lock:
        if get_engine() is None:
            return jsonify({
                "ok": False,
                "error": "Stockfish no está configurado. Indica su ruta en Ajustes.",
            }), 400

    _cleanup_bulk_jobs()
    with bulk_jobs_lock:
        for job in bulk_jobs.values():
            if job.get("username") == username.lower() and job.get("state") == "running":
                return jsonify({
                    "ok": False,
                    "error": "Ya hay un análisis en curso para este perfil.",
                }), 409

    job_id = uuid.uuid4().hex
    with bulk_jobs_lock:
        bulk_jobs[job_id] = {
            "state": "running",
            "progress": 0,
            "done": 0,
            "total": 0,
            "current_game": 0,
            "current_move": 0,
            "current_total": 0,
            "message": "Preparando partidas…",
            "error": None,
            "results": {},
            "stats": profile.get("stockfish_stats", {}),
            "cancel": False,
            "username": username.lower(),
            "created": time.time(),
        }
    threading.Thread(
        target=_run_bulk_analysis,
        args=(job_id, username, speed, only_pending),
        daemon=True,
    ).start()
    return jsonify({"ok": True, "job_id": job_id})


@app.route("/api/analyze/bulk_status/<job_id>", methods=["GET"])
def api_analyze_bulk_status(job_id):
    with bulk_jobs_lock:
        job = bulk_jobs.get(job_id)
        if job is None:
            return jsonify({"ok": False, "error": "Trabajo de análisis no encontrado."}), 404
        payload = {
            k: v for k, v in job.items()
            if k not in ("cancel", "created")
        }
        payload["ok"] = True
        return jsonify(payload)


@app.route("/api/analyze/bulk_cancel/<job_id>", methods=["POST"])
def api_analyze_bulk_cancel(job_id):
    with bulk_jobs_lock:
        job = bulk_jobs.get(job_id)
        if job is None:
            return jsonify({"ok": False, "error": "Trabajo no encontrado."}), 404
        if job.get("state") != "running":
            return jsonify({"ok": True, "state": job.get("state")})
        job["cancel"] = True
        return jsonify({"ok": True, "message": "Cancelando tras la partida actual…"})


@app.route("/api/analyze_game", methods=["POST"])
def api_analyze_game():
    """Versión síncrona (compatibilidad)."""
    data = request.get_json(force=True) or {}
    pgn_text = data.get("pgn", "")
    speed = clamp(data.get("time_per_move", 0.15), 0.03, 2.0)
    username = data.get("username") or load_config().get("last_username", "")
    game_id = data.get("game_id")
    try:
        result = analyse_game(pgn_text, speed)
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    except RuntimeError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    except Exception as e:
        return jsonify({"ok": False, "error": f"Error durante el análisis: {e}"}), 500
    result["profile"] = update_profile_with_analysis(username, game_id, result)
    return jsonify(result)


@app.route("/api/analysis/last", methods=["GET"])
def api_analysis_last():
    if not os.path.exists(LAST_ANALYSIS_PATH):
        return jsonify({"ok": False}), 404
    try:
        with open(LAST_ANALYSIS_PATH, "r", encoding="utf-8") as f:
            return jsonify({"ok": True, "result": json.load(f)})
    except Exception:
        return jsonify({"ok": False}), 404


if __name__ == "__main__":
    threading.Timer(1.0, lambda: webbrowser.open("http://127.0.0.1:5000")).start()
    try:
        app.run(host="127.0.0.1", port=5000, debug=False)
    finally:
        close_engine()
