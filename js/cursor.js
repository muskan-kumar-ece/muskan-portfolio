/* ============================================
   MUSKAN KUMAR - CUSTOM CURSOR ACCENT
   ============================================ */

class CustomCursor {
    constructor() {
        if (!window.matchMedia('(pointer: fine)').matches) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

        this.cursor = null;
        this.cursorOuter = null;
        this.mouseX = -100;
        this.mouseY = -100;
        this.outerX = -100;
        this.outerY = -100;
        this.rafId = null;

        this.init();
    }

    init() {
        this.createCursor();
        this.bindEvents();
    }

    createCursor() {
        this.cursor = document.createElement('div');
        this.cursor.className = 'custom-cursor';
        this.cursor.setAttribute('aria-hidden', 'true');

        this.cursorOuter = document.createElement('div');
        this.cursorOuter.className = 'cursor-outer';

        this.cursor.appendChild(this.cursorOuter);
        document.body.appendChild(this.cursor);

        const style = document.createElement('style');
        style.textContent = `
      .custom-cursor {
        pointer-events: none;
        position: fixed;
        inset: 0;
        z-index: 9999;
        opacity: 0;
        transition: opacity 0.2s ease;
      }
      .cursor-outer {
        position: fixed;
        width: 32px;
        height: 32px;
        border: 1.5px solid rgba(79, 140, 255, 0.5);
        border-radius: 50%;
        pointer-events: none;
        transform: translate(-50%, -50%);
        transition: width 0.2s ease, height 0.2s ease, border-color 0.2s ease;
      }
      .custom-cursor.hover .cursor-outer {
        width: 46px;
        height: 46px;
        border-color: #8b5cf6;
      }
      .custom-cursor.click .cursor-outer {
        transform: translate(-50%, -50%) scale(0.85);
      }
      @media (max-width: 1024px) {
        .custom-cursor { display: none; }
      }
    `;
        document.head.appendChild(style);
    }

    bindEvents() {
        const selector = 'a, button, input, textarea, select, [role="button"], .project-card, .social-card';

        document.addEventListener('mousemove', (e) => {
            this.mouseX = e.clientX;
            this.mouseY = e.clientY;
            this.cursor.style.opacity = '1';
            if (!this.rafId) {
                this.rafId = requestAnimationFrame(() => this.render());
            }
        }, { passive: true });

        document.addEventListener('mouseover', (e) => {
            if (e.target.closest(selector)) this.cursor.classList.add('hover');
        });
        document.addEventListener('mouseout', (e) => {
            if (e.target.closest(selector)) this.cursor.classList.remove('hover');
        });

        document.addEventListener('mousedown', () => this.cursor.classList.add('click'));
        document.addEventListener('mouseup', () => this.cursor.classList.remove('click'));
        document.addEventListener('mouseleave', () => { this.cursor.style.opacity = '0'; });
    }

    render() {
        const dx = this.mouseX - this.outerX;
        const dy = this.mouseY - this.outerY;
        this.outerX += dx * 0.22;
        this.outerY += dy * 0.22;

        this.cursorOuter.style.left = `${this.outerX}px`;
        this.cursorOuter.style.top = `${this.outerY}px`;

        if (Math.abs(dx) > 0.35 || Math.abs(dy) > 0.35) {
            this.rafId = requestAnimationFrame(() => this.render());
        } else {
            this.rafId = null;
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    new CustomCursor();
});
