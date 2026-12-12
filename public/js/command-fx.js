/**
 * Animated widgets for /roll, /flip and /8ball guard messages (v15.3).
 *
 * The server command engine attaches a structured `commandFx` object to
 * the guard message; this module turns it into a small animation built
 * only from textContent (never innerHTML), so a hostile answer string can
 * never become markup. CSS lives in base.css (.cmd-fx ...).
 */

// Pip layouts on a 3x3 grid (cells 1-9). Drawn with CSS dots, never with
// unicode dice glyphs, so the site stays free of global unicode emojis.
const DICE_PIPS = {
  1: [5],
  2: [1, 9],
  3: [1, 5, 9],
  4: [1, 3, 7, 9],
  5: [1, 3, 5, 7, 9],
  6: [1, 3, 4, 6, 7, 9]
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderRollFx(fx) {
  const wrap = el('div', 'cmd-fx cmd-roll');
  wrap.setAttribute('aria-hidden', 'true');
  const rolls = Array.isArray(fx.rolls) ? fx.rolls.slice(0, 20) : [];
  rolls.forEach((value, index) => {
    const die = el('span', 'cmd-die');
    die.style.animationDelay = `${index * 130}ms`;
    const numeric = Number(fx.sides) > 6 || Number(value) > 6 || !DICE_PIPS[Number(value)];
    if (numeric) {
      die.textContent = String(value);
      die.classList.add('is-numeric');
    } else {
      die.classList.add('is-pips');
      die.setAttribute('data-value', String(value));
      const active = new Set(DICE_PIPS[Number(value)]);
      for (let cell = 1; cell <= 9; cell += 1) {
        const pip = el('span', active.has(cell) ? 'cmd-pip is-on' : 'cmd-pip');
        pip.setAttribute('aria-hidden', 'true');
        die.append(pip);
      }
    }
    wrap.append(die);
  });
  if (Number.isFinite(Number(fx.total))) {
    wrap.append(el('span', 'cmd-fx-total', `= ${fx.total}`));
  }
  return wrap;
}

export function renderFlipFx(fx) {
  const wrap = el('div', 'cmd-fx cmd-flip-wrap');
  wrap.setAttribute('aria-hidden', 'true');
  const coin = el('div', `cmd-coin ${fx.result === 'tails' ? 'is-tails' : 'is-heads'}`);
  coin.append(el('span', 'cmd-coin-face cmd-coin-heads', 'H'), el('span', 'cmd-coin-face cmd-coin-tails', 'T'));
  wrap.append(coin);
  return wrap;
}

export function renderEightBallFx(fx) {
  const wrap = el('div', 'cmd-fx cmd-8ball-wrap');
  wrap.setAttribute('aria-hidden', 'true');
  const ball = el('div', 'cmd-8ball');
  const windowEl = el('div', 'cmd-8ball-window');
  const triangle = el('div', 'cmd-8ball-triangle');
  triangle.textContent = String(fx.answer || '8').slice(0, 48);
  windowEl.append(triangle);
  ball.append(el('span', 'cmd-8ball-number', '8'), windowEl);
  wrap.append(ball);
  return wrap;
}

export function renderCommandFx(fx) {
  if (!fx || typeof fx !== 'object') return null;
  if (fx.name === 'roll') return renderRollFx(fx);
  if (fx.name === 'flip') return renderFlipFx(fx);
  if (fx.name === '8ball') return renderEightBallFx(fx);
  return null;
}

/** Append the widget for a guard message (no-op for ordinary messages). */
export function mountCommandFx(message, container) {
  if (!message?.commandFx || !container) return false;
  const node = renderCommandFx(message.commandFx);
  if (!node) return false;
  container.append(node);
  return true;
}

export default { renderCommandFx, mountCommandFx };
