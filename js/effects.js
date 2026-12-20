/* ============================================
   MUSKAN KUMAR - EFFECTS
   Tilt cards, magnetic buttons, scroll reveals, typing text
   ============================================ */

// ============================================
// SCROLL REVEAL (Intersection Observer)
// ============================================
function initScrollReveal() {
    const revealElements = document.querySelectorAll('.reveal, .reveal-left, .reveal-right, .reveal-scale');

    const revealVisibleOrPassed = () => {
        if (window.location.hash && window.location.hash.length > 1) {
            try {
                const target = document.querySelector(window.location.hash);
                if (target) {
                    if (target.classList.contains('reveal') || target.classList.contains('reveal-left') || target.classList.contains('reveal-right') || target.classList.contains('reveal-scale')) {
                        target.classList.add('active');
                    }
                    target.querySelectorAll('.reveal, .reveal-left, .reveal-right, .reveal-scale').forEach(el => el.classList.add('active'));
                }
            } catch (_) {}
        }
        revealElements.forEach(el => {
            if (el.classList.contains('active')) return;
            const rect = el.getBoundingClientRect();
            if (rect.top < window.innerHeight || rect.bottom <= window.innerHeight) {
                el.classList.add('active');
            }
        });
    };

    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('active');
                observer.unobserve(entry.target);
            }
        });
    }, {
        threshold: 0.05,
        rootMargin: '0px 0px -20px 0px'
    });

    revealElements.forEach(el => observer.observe(el));

    // Also reveal elements already above/in viewport on load or after anchor/fast scroll jumps
    revealVisibleOrPassed();
    requestAnimationFrame(revealVisibleOrPassed);
    window.addEventListener('load', () => {
        revealVisibleOrPassed();
        setTimeout(revealVisibleOrPassed, 150);
    });
    window.addEventListener('scroll', revealVisibleOrPassed, { passive: true });
    window.addEventListener('hashchange', () => setTimeout(revealVisibleOrPassed, 120));
}

// ============================================
// TILT CARD EFFECT
// ============================================
function initTiltCards() {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const cards = document.querySelectorAll('.tilt-card');

    cards.forEach(card => {
        card.addEventListener('mousemove', (e) => {
            const rect = card.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const y = e.clientY - rect.top;

            const centerX = rect.width / 2;
            const centerY = rect.height / 2;

            const rotateX = (y - centerY) / 10;
            const rotateY = (centerX - x) / 10;

            card.style.transform = `perspective(1000px) rotateX(${rotateX}deg) rotateY(${rotateY}deg) scale3d(1.02, 1.02, 1.02)`;
        });

        card.addEventListener('mouseleave', () => {
            card.style.transform = 'perspective(1000px) rotateX(0) rotateY(0) scale3d(1, 1, 1)';
        });
    });
}

// ============================================
// MAGNETIC BUTTON EFFECT
// ============================================
function initMagneticButtons() {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const buttons = document.querySelectorAll('.magnetic-btn');

    buttons.forEach(btn => {
        btn.addEventListener('mousemove', (e) => {
            const rect = btn.getBoundingClientRect();
            const x = e.clientX - rect.left - rect.width / 2;
            const y = e.clientY - rect.top - rect.height / 2;

            btn.style.transform = `translate(${x * 0.3}px, ${y * 0.3}px)`;
        });

        btn.addEventListener('mouseleave', () => {
            btn.style.transform = 'translate(0, 0)';
        });
    });
}

// ============================================
// TYPING TEXT EFFECT
// ============================================
class TypeWriter {
    constructor(element, words, wait = 3000) {
        this.element = element;
        this.words = words;
        this.wait = wait;
        this.wordIndex = 0;
        this.text = '';
        this.isDeleting = false;
        this.type();
    }

    type() {
        const current = this.wordIndex % this.words.length;
        const fullText = this.words[current];

        if (this.isDeleting) {
            this.text = fullText.substring(0, this.text.length - 1);
        } else {
            this.text = fullText.substring(0, this.text.length + 1);
        }

        this.element.innerHTML = `<span class="typing-text">${this.text}</span>`;

        let typeSpeed = 100;

        if (this.isDeleting) {
            typeSpeed /= 2;
        }

        if (!this.isDeleting && this.text === fullText) {
            typeSpeed = this.wait;
            this.isDeleting = true;
        } else if (this.isDeleting && this.text === '') {
            this.isDeleting = false;
            this.wordIndex++;
            typeSpeed = 500;
        }

        setTimeout(() => this.type(), typeSpeed);
    }
}

function initTypingEffect() {
    const element = document.querySelector('.typing-container');
    if (!element) return;

    const words = (element.dataset.words?.split(',') || [
        'ECE Undergraduate @ MRCET',
        'Edge AI & TinyML Builder',
        'Computer Vision & Python Dev',
        'Full-Stack Systems Engineer'
    ]).map(w => w.trim()).filter(Boolean);

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        element.innerHTML = `<span class="typing-text">${words[0] || ''}</span>`;
        return;
    }

    new TypeWriter(element, words, 2200);
}

// ============================================
// PARALLAX EFFECT
// ============================================
function initParallax() {
    const parallaxElements = document.querySelectorAll('.parallax');

    window.addEventListener('scroll', () => {
        const scrollY = window.scrollY;

        parallaxElements.forEach(el => {
            const speed = el.dataset.speed || 0.5;
            el.style.transform = `translateY(${scrollY * speed}px)`;
        });
    });
}

// ============================================
// GALLERY MODAL
// ============================================
function initGalleryModal() {
    const galleryItems = document.querySelectorAll('.gallery-item');
    const modalBackdrop = document.querySelector('.modal-backdrop');
    const modal = document.querySelector('.modal');
    const modalImage = modal?.querySelector('.modal-image');
    const modalClose = modal?.querySelector('.modal-close');
    let lastTrigger = null;

    if (!modal) return;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Certificate preview dialog');

    galleryItems.forEach(item => {
        const openItem = () => {
            const img = item.querySelector('img');
            const imgSrc = img?.src;
            if (modalImage && imgSrc) {
                lastTrigger = item;
                modalImage.src = imgSrc;
                modalImage.alt = img.alt || 'Certificate preview';
                modalBackdrop?.classList.add('active');
                modal.classList.add('active');
                document.body.style.overflow = 'hidden';
                modalClose?.focus();
            }
        };

        item.addEventListener('click', openItem);
        if (item.tagName !== 'BUTTON') {
            item.setAttribute('tabindex', '0');
            item.setAttribute('role', 'button');
            item.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openItem();
                }
            });
        }
    });

    modalClose?.addEventListener('click', closeModal);
    modalBackdrop?.addEventListener('click', closeModal);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.classList.contains('active')) closeModal();
    });

    function closeModal() {
        modalBackdrop?.classList.remove('active');
        modal.classList.remove('active');
        document.body.style.overflow = '';
        if (modalImage) modalImage.removeAttribute('src');
        lastTrigger?.focus();
        lastTrigger = null;
    }
}

// ============================================
// TABS / FILTERS
// ============================================
function initTabs() {
    const tabContainers = document.querySelectorAll('.tabs');

    tabContainers.forEach(container => {
        const tabs = container.querySelectorAll('.tab');
        const targetId = container.dataset.target;
        const items = document.querySelectorAll(`${targetId} [data-category]`);

        tabs.forEach(tab => {
            tab.addEventListener('click', () => {
                // Update active tab
                tabs.forEach(t => t.classList.remove('active'));
                tab.classList.add('active');

                // Filter items
                const category = tab.dataset.category;

                items.forEach(item => {
                    if (category === 'all' || item.dataset.category === category) {
                        item.style.display = '';
                        item.classList.add('reveal');
                        setTimeout(() => item.classList.add('active'), 50);
                    } else {
                        item.style.display = 'none';
                        item.classList.remove('active');
                    }
                });
            });
        });
    });
}

// ============================================
// TIMELINE ANIMATION
// ============================================
function initTimeline() {
    const timeline = document.querySelector('.timeline');
    const timelineLine = document.querySelector('.timeline-line');
    const timelineItems = document.querySelectorAll('.timeline-item');

    if (!timeline) return;

    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                timelineLine?.classList.add('animate');

                timelineItems.forEach((item, index) => {
                    setTimeout(() => {
                        item.classList.add('active');
                    }, index * 200);
                });

                observer.unobserve(entry.target);
            }
        });
    }, { threshold: 0.2 });

    observer.observe(timeline);
}

// ============================================
// INITIALIZE ALL EFFECTS
// ============================================
document.addEventListener('DOMContentLoaded', () => {
    initScrollReveal();
    initTiltCards();
    initMagneticButtons();
    initTypingEffect();
    initParallax();
    initGalleryModal();
    initTabs();
    initTimeline();
});
