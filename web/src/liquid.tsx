import { useEffect, useLayoutEffect, useRef } from 'react';
import { prefersReducedMotion } from './motion';

// "Liquid" motion: things grow out of what you touched, and move like they have weight.
// One spring curve everywhere so the whole app feels like one material. Skipped entirely
// when the person prefers reduced motion.

/** A gentle spring (settles with one small overshoot), for the Web Animations API. */
export const SPRING = 'linear(0, 0.04, 0.139, 0.271, 0.417, 0.561, 0.693, 0.807, 0.9, 0.971, 1.023, 1.056, 1.076, 1.083, 1.082, 1.075, 1.065, 1.053, 1.041, 1.029, 1.019, 1.011, 1.004, 0.999, 0.996, 0.994, 0.993, 0.993, 0.995, 0.998, 1)';

/**
 * One tooltip for the whole app. Hover or focus anything with `data-tip` (or a `title`, which
 * is taken over so the browser's own tooltip doesn't double up) and the bubble appears; move
 * to the next one quickly and it glides there instead of disappearing and reappearing.
 */
export function LiquidTooltip() {
  const bubble = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bubble.current;
    if (!el) return;
    const reduce = prefersReducedMotion();
    let current: HTMLElement | null = null;
    let hideTimer = 0;
    let visible = false;

    const targetOf = (node: EventTarget | null): HTMLElement | null => {
      const t = (node as HTMLElement | null)?.closest?.<HTMLElement>('[data-tip], [title]');
      if (!t || t.closest('.liquid-tip')) return null;
      if (t.hasAttribute('title')) {
        const text = t.getAttribute('title');
        t.removeAttribute('title');
        if (text) t.setAttribute('data-tip', text);
      }
      return t.dataset.tip ? t : null;
    };

    const place = (t: HTMLElement) => {
      el.textContent = t.dataset.tip!;
      const r = t.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const above = r.top > h + 14;
      const x = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
      const y = above ? r.top - h - 8 : r.bottom + 8;
      // First appearance pops from the target; after that it glides from where it was.
      el.style.transition = visible && !reduce ? '' : 'none';
      el.style.transform = `translate(${x}px, ${y}px)`;
      el.dataset.side = above ? 'top' : 'bottom';
      if (!visible) {
        void el.offsetWidth;
        el.style.transition = '';
      }
      el.classList.add('on');
      visible = true;
    };

    const show = (e: Event) => {
      const t = targetOf(e.target);
      if (!t) return;
      window.clearTimeout(hideTimer);
      if (t === current && visible) return;
      current = t;
      place(t);
    };
    const hide = (e: Event) => {
      const next = targetOf((e as PointerEvent).relatedTarget);
      if (next) return;
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        el.classList.remove('on');
        visible = false;
        current = null;
      }, 90);
    };
    const away = () => {
      el.classList.remove('on');
      visible = false;
      current = null;
    };

    document.addEventListener('pointerover', show);
    document.addEventListener('pointerout', hide);
    document.addEventListener('focusin', show);
    document.addEventListener('focusout', hide);
    window.addEventListener('scroll', away, true);
    document.addEventListener('pointerdown', away);
    return () => {
      document.removeEventListener('pointerover', show);
      document.removeEventListener('pointerout', hide);
      document.removeEventListener('focusin', show);
      document.removeEventListener('focusout', hide);
      window.removeEventListener('scroll', away, true);
      document.removeEventListener('pointerdown', away);
    };
  }, []);
  return <div ref={bubble} className="liquid-tip" role="tooltip" aria-hidden />;
}

/**
 * A highlight that flows from one item to another like a drop of liquid: the leading edge
 * moves first, the trailing edge catches up, so it stretches mid-way and settles with a spring.
 * `selector` finds the active item inside `container`; `axis` is the direction items run.
 */
export function useLiquidIndicator(container: React.RefObject<HTMLElement>, indicator: React.RefObject<HTMLElement>, selector: string, key: unknown, axis: 'x' | 'y' = 'x') {
  const last = useRef<{ at: number; size: number } | null>(null);
  useLayoutEffect(() => {
    const vertical = axis === 'y';
    const T = vertical ? 'translateY' : 'translateX';
    const S = vertical ? 'height' : 'width';
    const place = (animate: boolean) => {
      const box = container.current;
      const ind = indicator.current;
      const active = box?.querySelector<HTMLElement>(selector);
      if (!box || !ind) return;
      if (!active) {
        ind.style.opacity = '0';
        last.current = null;
        return;
      }
      const next = vertical ? { at: active.offsetTop, size: active.offsetHeight } : { at: active.offsetLeft, size: active.offsetWidth };
      if (vertical) {
        ind.style.left = `${active.offsetLeft}px`;
        ind.style.width = `${active.offsetWidth}px`;
      } else {
        ind.style.top = '';
      }
      ind.style.opacity = '1';
      ind.style[S] = `${next.size}px`;
      ind.style.transform = `${T}(${next.at}px)`;
      const from = last.current;
      last.current = next;
      if (!animate || !from || prefersReducedMotion() || (from.at === next.at && from.size === next.size)) return;
      const forward = next.at > from.at;
      const start = Math.min(from.at, next.at);
      const span = Math.max(from.at + from.size, next.at + next.size) - start;
      ind.animate(
        [
          { transform: `${T}(${from.at}px)`, [S]: `${from.size}px` },
          // Stretched across both, leaning towards where it's going.
          { transform: `${T}(${forward ? start + span * 0.18 : start}px)`, [S]: `${span * 0.82}px`, offset: 0.4 },
          { transform: `${T}(${next.at}px)`, [S]: `${next.size}px` },
        ],
        { duration: 640, easing: SPRING },
      );
    };
    place(true);
    const onResize = () => place(false);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [container, indicator, selector, key, axis]);
}
