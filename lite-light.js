// LiteLight - A lightweight, elegant lightbox utility
// npm: litelight-js | Demo: https://litelightbox.com
// AI agents: see AGENTS.md and llms-full.txt in this package
// Author: Byron Johnson
// License: MIT

// Initialization guard to prevent duplicate listeners
let initialized = false;

// Preloaded images cache (capped LRU)
const PRELOAD_CACHE_MAX = 20;
const preloadedImages = new Map();

// Touch and zoom state variables
let touchState = {
  startX: 0,
  startY: 0,
  initialDistance: 0,
  isZooming: false,
  lastCenterX: 0,
  lastCenterY: 0
};

let zoomState = {
  scale: 1,
  x: 0,
  y: 0,
  initialScale: 1,
  initialX: 0,
  initialY: 0
};

// Constants for performance
const ZOOM_TOLERANCE = 0.01;
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;

// rAF batching flag for zoom transforms
let rafPending = false;

const mobileMediaQuery = typeof window !== 'undefined'
  ? window.matchMedia('(max-width: 768px)')
  : { matches: false };

// Utility functions
function preloadImage(url) {
  if (preloadedImages.has(url)) {
    const img = preloadedImages.get(url);
    preloadedImages.delete(url);
    preloadedImages.set(url, img);
    return img;
  }

  if (preloadedImages.size >= PRELOAD_CACHE_MAX) {
    const oldestKey = preloadedImages.keys().next().value;
    preloadedImages.delete(oldestKey);
  }

  const img = new Image();
  img.src = url;
  preloadedImages.set(url, img);
  return img;
}

function scheduleIdlePreload(fn) {
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(fn, { timeout: 2000 });
  } else {
    setTimeout(fn, 0);
  }
}

// Store scroll position globally
let storedScrollPosition = 0;

function disableBodyScroll() {
  storedScrollPosition = window.scrollY;
  document.body.style.position = 'fixed';
  document.body.style.top = `-${storedScrollPosition}px`;
  document.body.style.width = '100%';
  document.body.style.overflowY = 'scroll';
}

function enableBodyScroll() {
  document.body.style.position = '';
  document.body.style.top = '';
  document.body.style.width = '';
  document.body.style.overflowY = '';

  window.scrollTo({
    top: storedScrollPosition,
    left: 0,
    behavior: 'instant'
  });
}

function getTouchDistance(touches) {
  if (touches.length < 2) return 0;

  const touch1 = touches[0];
  const touch2 = touches[1];

  return Math.sqrt(
    Math.pow(touch2.screenX - touch1.screenX, 2) +
    Math.pow(touch2.screenY - touch1.screenY, 2)
  );
}

function getTouchCenter(touches) {
  if (touches.length < 2) return { x: touches[0].screenX, y: touches[0].screenY };

  const touch1 = touches[0];
  const touch2 = touches[1];

  return {
    x: (touch1.screenX + touch2.screenX) / 2,
    y: (touch1.screenY + touch2.screenY) / 2
  };
}

function applyZoomTransform(imageElement) {
  // translate3d keeps the same scale-then-translate math while promoting a GPU layer (helps iOS)
  imageElement.style.transform =
    `scale(${zoomState.scale}) translate3d(${zoomState.x}px, ${zoomState.y}px, 0)`;
}

function scheduleZoomUpdate(imageElement) {
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(() => {
      applyZoomTransform(imageElement);
      rafPending = false;
    });
  }
}

function resetZoom(imageElement, smooth = false) {
  const wasZoomed = !isApproximatelyOne(zoomState.scale) || zoomState.x !== 0 || zoomState.y !== 0;
  zoomState.scale = 1;
  zoomState.x = 0;
  zoomState.y = 0;

  if (smooth && wasZoomed) {
    applyZoomTransform(imageElement);
  } else {
    imageElement.classList.add('lite-light-no-transform-transition');
    applyZoomTransform(imageElement);
    requestAnimationFrame(() => {
      imageElement.classList.remove('lite-light-no-transform-transition');
    });
  }
}

function waitTransition(element, propertyName, durationMs, callback) {
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    element.removeEventListener('transitionend', onTransitionEnd);
    callback();
  };
  const onTransitionEnd = (e) => {
    if (e.target !== element || e.propertyName !== propertyName) return;
    finish();
  };
  element.addEventListener('transitionend', onTransitionEnd);
  setTimeout(finish, durationMs + 50);
}

function setImageZoomingActive(imageElement, active) {
  imageElement.classList.toggle('lite-light-zooming', active);
  const overlay = imageElement.parentElement;
  if (overlay) overlay.classList.toggle('lite-light-gesture', active);
}

const MISSING_IMAGE_DELAY_MS = 1000;

function whenImageReady(img, onSuccess, onFailure) {
  const succeed = () => onSuccess();
  const fail = () => onFailure();

  if (img.complete && img.naturalWidth) {
    if (img.decode) img.decode().then(succeed).catch(succeed);
    else succeed();
    return;
  }

  // A cached failure is already complete and will not fire load or error again.
  if (img.complete) {
    fail();
    return;
  }

  img.onload = () => {
    if (img.decode) img.decode().then(succeed).catch(succeed);
    else succeed();
  };
  img.onerror = fail;
}

function isApproximatelyOne(value) {
  return Math.abs(value - 1) < ZOOM_TOLERANCE;
}

function groupAttributeSelector(attributeName) {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(attributeName)
    : String(attributeName).replace(/(["\\])/g, '\\$1');
  return `[${escaped}]`;
}

// null = default gallery (no group attribute on the trigger or an ancestor).
// A string (including "") is an explicit group. Existing markup has no group
// attribute, so those triggers stay in one shared gallery.
function getGroupKey(element, selector, attributeName) {
  const owner = element.closest(selector);
  return owner ? owner.getAttribute(attributeName) : null;
}

function collectGalleryImages(trigger, config) {
  const attributeName = config.groupAttribute;
  const selector = groupAttributeSelector(attributeName);
  const groupKey = getGroupKey(trigger, selector, attributeName);
  return Array.from(document.querySelectorAll(config.imageSelector)).filter((element) => {
    if (!element.hasAttribute(config.imageUrlAttribute)) return false;
    return getGroupKey(element, selector, attributeName) === groupKey;
  });
}

// Opt-in: one trigger stays on the page. The rest stay in the DOM so the
// open lightbox can still cycle them. coverAttribute marks the gallery
// (wrapper, or each trigger). thumbAttribute marks the visible trigger;
// otherwise the first trigger in DOM order stays visible.
function applyCoverGalleries(config) {
  const coverSelector = groupAttributeSelector(config.coverAttribute);
  if (!document.querySelector(coverSelector)) return;

  const groupSelector = groupAttributeSelector(config.groupAttribute);
  const sets = new Map();

  document.querySelectorAll(config.imageSelector).forEach((el) => {
    if (!el.hasAttribute(config.imageUrlAttribute)) return;

    const cover = el.parentElement && el.parentElement.closest(coverSelector);
    if (!cover && !el.hasAttribute(config.coverAttribute)) return;

    const groupKey = getGroupKey(el, groupSelector, config.groupAttribute);
    const scope = cover || groupKey;
    let bucket = sets.get(scope);
    if (!bucket) sets.set(scope, bucket = new Map());

    const groupId = groupKey === null ? '\0' : groupKey;
    let list = bucket.get(groupId);
    if (!list) bucket.set(groupId, list = []);
    list.push(el);
  });

  sets.forEach((bucket, scope) => {
    const cover = scope && scope.nodeType === 1 ? scope : null;
    bucket.forEach((list) => {
      if (list.length < 2) return;
      const marked = list.find((el) => el.hasAttribute(config.thumbAttribute));
      const thumb = marked || list[0];
      for (let i = 0; i < list.length; i++) {
        if (list[i] !== thumb) concealCoverTrigger(list[i], thumb, cover, config.imageSelector);
      }
    });
  });
}

function concealCoverTrigger(el, thumb, cover, selector) {
  let node = el;
  let parent = el.parentElement;
  while (
    parent &&
    parent !== cover &&
    !parent.contains(thumb) &&
    parent.querySelectorAll(selector).length === 1
  ) {
    node = parent;
    parent = parent.parentElement;
  }
  node.hidden = true;
  node.classList.add('lite-light-collapsed');
}

// Initialize lightbox functionality
export function initLiteLight(options = {}) {
  if (initialized) return;
  initialized = true;

  const config = {
    imageSelector: options.imageSelector || 'img[data-lightbox]',
    imageUrlAttribute: options.imageUrlAttribute || 'data-lightbox',
    lightboxClass: options.lightboxClass || 'lite-light',
    swipeThreshold: options.swipeThreshold || 50,
    fadeAnimationDuration: options.fadeAnimationDuration || 150,
    ...options
  };
  config.groupAttribute = config.groupAttribute || 'data-lightbox-group';
  config.coverAttribute = config.coverAttribute || 'data-lightbox-cover';
  config.thumbAttribute = config.thumbAttribute || 'data-lightbox-thumb';

  applyCoverGalleries(config);

  if (!document.querySelector(`.${config.lightboxClass}`)) {
    createLightboxHTML(config.lightboxClass);
  }

  const lightbox = document.querySelector(`.${config.lightboxClass}`);
  const lightboxImage = lightbox.querySelector('img');
  const prevButton = lightbox.querySelector('.lite-light-prev');
  const nextButton = lightbox.querySelector('.lite-light-next');
  const closeButton = lightbox.querySelector('.lite-light-close');

  document.addEventListener('click', (e) => {
    // Trigger element may be an <img> (default) or any element matched by a
    // custom imageSelector (e.g. 'a[data-lightbox]' for text-link triggers)
    // — walk up from the click target instead of hardcoding tagName === IMG.
    const trigger = e.target.closest(config.imageSelector);
    if (!trigger || !trigger.hasAttribute(config.imageUrlAttribute)) return;
    // Allow modified clicks (new tab / new window) to keep native <a> behavior
    if (
      trigger.tagName === 'A' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey
    ) {
      e.preventDefault();
    }

    const images = collectGalleryImages(trigger, config);
    let currentIndex = images.findIndex(img => img === trigger);
    if (currentIndex < 0) return;
    let isNavigating = false;
    let session = 0;
    const canNavigate = images.length > 1;

    function syncNavigationControls() {
      lightbox.classList.toggle('lite-light-single', !canNavigate);
      prevButton.hidden = !canNavigate;
      nextButton.hidden = !canNavigate;
    }

    function preloadAdjacentImages(currentIdx) {
      if (!canNavigate) return;
      const prevIdx = (currentIdx - 1 + images.length) % images.length;
      const nextIdx = (currentIdx + 1) % images.length;

      preloadImage(images[prevIdx].getAttribute(config.imageUrlAttribute));
      preloadImage(images[nextIdx].getAttribute(config.imageUrlAttribute));
    }

    function setLoading(active) {
      lightbox.classList.toggle('lite-light-loading', active);
    }

    function clearEntranceClasses() {
      lightboxImage.classList.remove('lite-light-entering', 'lite-light-entered');
    }

    function fadeImage(toOpacity, durationMs, callback) {
      lightboxImage.style.opacity = String(toOpacity);
      waitTransition(lightboxImage, 'opacity', durationMs, callback);
    }

    function skipMissingImage(direction, spinnerStartedAt, tried) {
      const sessionAtFailure = session;
      isNavigating = true;
      setLoading(true);
      const delay = Math.max(0, MISSING_IMAGE_DELAY_MS - (Date.now() - spinnerStartedAt));

      setTimeout(() => {
        if (sessionAtFailure !== session) return;
        if (!lightbox.classList.contains('lite-light-active')) return;

        isNavigating = false;
        const nextIndex = (currentIndex + direction + images.length) % images.length;
        if (!canNavigate || tried.has(nextIndex)) {
          setLoading(false);
          return;
        }

        navigateToImage(nextIndex, direction, tried);
      }, delay);
    }

    function navigateToImage(index, direction = 1, tried = new Set()) {
      if (!canNavigate || isNavigating) return;
      isNavigating = true;

      currentIndex = (index + images.length) % images.length;

      const nextImageUrl = images[currentIndex].getAttribute(config.imageUrlAttribute);
      const preloaded = preloadImage(nextImageUrl);
      const fadeMs = config.fadeAnimationDuration;

      const finishNavigation = () => {
        scheduleIdlePreload(() => preloadAdjacentImages(currentIndex));
        isNavigating = false;
      };

      const fadeIn = () => {
        lightboxImage.style.opacity = '0';
        void lightboxImage.offsetWidth;
        fadeImage(1, fadeMs, finishNavigation);
      };

      const showLoadedImage = () => {
        lightboxImage.src = nextImageUrl;
        lightboxImage.alt = images[currentIndex].alt || '';
        resetZoom(lightboxImage);
        setLoading(false);
        fadeIn();
      };

      const swapImage = () => {
        const spinnerStartedAt = Date.now();
        const ready = preloaded.complete && preloaded.naturalWidth;
        if (!ready) setLoading(true);
        whenImageReady(preloaded, showLoadedImage, () => {
          tried.add(currentIndex);
          skipMissingImage(direction, spinnerStartedAt, tried);
        });
      };

      const fadeOut = () => fadeImage(0, fadeMs, swapImage);

      if (tried.size > 0) {
        swapImage();
        return;
      }

      if (!isApproximatelyOne(zoomState.scale)) {
        resetZoom(lightboxImage, true);
        lightboxImage.addEventListener('transitionend', function onZoomEnd(e) {
          if (e.propertyName !== 'transform') return;
          lightboxImage.removeEventListener('transitionend', onZoomEnd);
          fadeOut();
        });
      } else {
        fadeOut();
      }
    }

    function performAction(action) {
      switch (action) {
        case 'close':
          closeLightbox();
          break;
        case 'prev':
          navigateToImage(currentIndex - 1, -1);
          break;
        case 'next':
          navigateToImage(currentIndex + 1, 1);
          break;
      }
    }

    function handleTouchStart(e) {
      const touches = e.touches;

      if (touches.length === 1) {
        const touch = touches[0];
        touchState.startX = touch.screenX;
        touchState.startY = touch.screenY;
        touchState.lastCenterX = touch.screenX;
        touchState.lastCenterY = touch.screenY;
        touchState.isZooming = false;

        zoomState.initialScale = zoomState.scale;
        zoomState.initialX = zoomState.x;
        zoomState.initialY = zoomState.y;
      } else if (touches.length === 2) {
        touchState.initialDistance = getTouchDistance(touches);
        const center = getTouchCenter(touches);
        touchState.lastCenterX = center.x;
        touchState.lastCenterY = center.y;

        zoomState.initialScale = zoomState.scale;
        zoomState.initialX = zoomState.x;
        zoomState.initialY = zoomState.y;
        touchState.isZooming = true;
        setImageZoomingActive(lightboxImage, true);
      }
    }

    function handleTouchMove(e) {
      const touches = e.touches;
      // Non-passive listener: block browser page zoom/pan while we handle image gestures
      if (touches.length >= 2 || zoomState.scale > MIN_ZOOM) {
        e.preventDefault();
      }

      if (touches.length === 2) {
        const currentDistance = getTouchDistance(touches);
        const center = getTouchCenter(touches);

        if (touchState.initialDistance > 0) {
          const scaleChange = currentDistance / touchState.initialDistance;
          zoomState.scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomState.initialScale * scaleChange));

          if (isApproximatelyOne(zoomState.scale)) {
            zoomState.x = 0;
            zoomState.y = 0;
          } else {
            const deltaX = center.x - touchState.lastCenterX;
            const deltaY = center.y - touchState.lastCenterY;

            if (zoomState.scale > MIN_ZOOM) {
              zoomState.x = zoomState.initialX + deltaX / zoomState.scale;
              zoomState.y = zoomState.initialY + deltaY / zoomState.scale;
            }
          }

          scheduleZoomUpdate(lightboxImage);
          setImageZoomingActive(lightboxImage, true);
        }

        touchState.lastCenterX = center.x;
        touchState.lastCenterY = center.y;
        touchState.isZooming = true;
      } else if (touches.length === 1 && zoomState.scale > MIN_ZOOM) {
        const touch = touches[0];
        const deltaX = touch.screenX - touchState.lastCenterX;
        const deltaY = touch.screenY - touchState.lastCenterY;

        zoomState.x += deltaX / zoomState.scale;
        zoomState.y += deltaY / zoomState.scale;

        scheduleZoomUpdate(lightboxImage);
        setImageZoomingActive(lightboxImage, true);

        touchState.lastCenterX = touch.screenX;
        touchState.lastCenterY = touch.screenY;
        touchState.isZooming = true;
      }
    }

    function handleTouchEnd(e) {
      if (e.changedTouches.length === 1 && !touchState.isZooming && e.touches.length === 0 && isApproximatelyOne(zoomState.scale)) {
        const touch = e.changedTouches[0];
        const swipeDistanceX = touch.screenX - touchState.startX;
        const swipeDistanceY = touch.screenY - touchState.startY;

        if (Math.abs(swipeDistanceX) > Math.abs(swipeDistanceY) &&
            Math.abs(swipeDistanceX) > config.swipeThreshold) {
          navigateToImage(
            swipeDistanceX > 0 ? currentIndex - 1 : currentIndex + 1,
            swipeDistanceX > 0 ? -1 : 1
          );
          e.stopPropagation();
        }
      }

      if (e.touches.length === 0) {
        if (isApproximatelyOne(zoomState.scale) && zoomState.scale !== 1) {
          resetZoom(lightboxImage, true);
        }
        touchState.isZooming = false;
        touchState.initialDistance = 0;
        setImageZoomingActive(lightboxImage, false);
      }
    }

    function handleKeyboardNav(e) {
      switch (e.key) {
        case 'ArrowLeft':
          if (!canNavigate) break;
          performAction('prev');
          e.preventDefault();
          break;
        case 'ArrowRight':
          if (!canNavigate) break;
          performAction('next');
          e.preventDefault();
          break;
        case 'Escape':
          performAction('close');
          e.preventDefault();
          break;
        case 'Enter':
        case ' ':
          if (document.activeElement === closeButton) {
            performAction('close');
            e.preventDefault();
          } else if (document.activeElement === prevButton && !mobileMediaQuery.matches) {
            performAction('prev');
            e.preventDefault();
          } else if (document.activeElement === nextButton && !mobileMediaQuery.matches) {
            performAction('next');
            e.preventDefault();
          }
          break;
      }
    }

    function handleFocusTrap(e) {
      if (e.key !== 'Tab') return;

      const focusableElements = mobileMediaQuery.matches || !canNavigate
        ? [closeButton]
        : [closeButton, prevButton, nextButton];

      const firstElement = focusableElements[0];
      const lastElement = focusableElements[focusableElements.length - 1];

      if (e.shiftKey) {
        if (document.activeElement === firstElement || !lightbox.contains(document.activeElement)) {
          e.preventDefault();
          lastElement.focus();
        }
      } else {
        if (document.activeElement === lastElement || !lightbox.contains(document.activeElement)) {
          e.preventDefault();
          firstElement.focus();
        }
      }
    }

    function handleControlClick(e) {
      e.stopPropagation();
      const target = e.currentTarget;
      if (target === closeButton) performAction('close');
      else if (target === prevButton) performAction('prev');
      else if (target === nextButton) performAction('next');
    }

    function handleBackgroundClick(e) {
      e.stopPropagation();
      performAction('close');
    }

    // Safari legacy gesture events — block page pinch-zoom while the overlay handles it
    function preventSafariPageZoom(e) {
      e.preventDefault();
    }

    function closeLightbox() {
      session += 1;
      lightbox.classList.remove('lite-light-active', 'lite-light-loading', 'lite-light-single');
      prevButton.hidden = false;
      nextButton.hidden = false;
      resetZoom(lightboxImage, true);
      setImageZoomingActive(lightboxImage, false);
      clearEntranceClasses();
      lightboxImage.style.opacity = '';
      lightboxImage.style.transform = '';
      enableBodyScroll();

      document.removeEventListener('keydown', handleKeyboardNav);
      document.removeEventListener('keydown', handleFocusTrap);
      lightbox.removeEventListener('touchstart', handleTouchStart);
      lightbox.removeEventListener('touchmove', handleTouchMove);
      lightbox.removeEventListener('touchend', handleTouchEnd);
      lightbox.removeEventListener('gesturestart', preventSafariPageZoom);
      lightbox.removeEventListener('gesturechange', preventSafariPageZoom);
      prevButton.removeEventListener('click', handleControlClick);
      nextButton.removeEventListener('click', handleControlClick);
      closeButton.removeEventListener('click', handleControlClick);
      lightbox.removeEventListener('click', handleBackgroundClick);
    }

    const currentUrl = images[currentIndex].getAttribute(config.imageUrlAttribute);
    const fadeMs = config.fadeAnimationDuration;
    const preloadedCurrent = preloadImage(currentUrl);

    lightbox.style.setProperty('--ll-duration', `${fadeMs}ms`);
    syncNavigationControls();
    lightbox.classList.add('lite-light-active');
    disableBodyScroll();
    closeButton.focus();

    scheduleIdlePreload(() => preloadAdjacentImages(currentIndex));

    const spinnerStartedAt = Date.now();
    const needsLoad = !(preloadedCurrent.complete && preloadedCurrent.naturalWidth);
    if (needsLoad) setLoading(true);
    whenImageReady(preloadedCurrent, () => {
      lightboxImage.src = currentUrl;
      lightboxImage.alt = images[currentIndex].alt || '';
      lightboxImage.style.transform = '';
      clearEntranceClasses();
      lightboxImage.classList.add('lite-light-entering');
      lightboxImage.style.opacity = '0';
      void lightboxImage.offsetWidth;
      lightboxImage.style.opacity = '1';
      lightboxImage.classList.add('lite-light-entered');
      setLoading(false);

      waitTransition(lightboxImage, 'opacity', fadeMs, () => {
        clearEntranceClasses();
        resetZoom(lightboxImage);
      });
    }, () => {
      lightboxImage.style.opacity = '0';
      skipMissingImage(1, spinnerStartedAt, new Set([currentIndex]));
    });

    lightbox.addEventListener('touchstart', handleTouchStart, { passive: true });
    // touchmove must be non-passive so preventDefault can block browser page zoom
    lightbox.addEventListener('touchmove', handleTouchMove, { passive: false });
    lightbox.addEventListener('touchend', handleTouchEnd, { passive: true });
    lightbox.addEventListener('gesturestart', preventSafariPageZoom, { passive: false });
    lightbox.addEventListener('gesturechange', preventSafariPageZoom, { passive: false });

    document.addEventListener('keydown', handleKeyboardNav);
    document.addEventListener('keydown', handleFocusTrap);

    prevButton.addEventListener('click', handleControlClick);
    nextButton.addEventListener('click', handleControlClick);
    closeButton.addEventListener('click', handleControlClick);
    lightbox.addEventListener('click', handleBackgroundClick);
  });
}

function createLightboxHTML(lightboxClass) {
  const lightboxHTML = `
    <div class="${lightboxClass}" role="dialog" aria-modal="true" aria-label="Image lightbox">
      <div class="lite-light-prev lite-light-button" role="button" aria-label="Previous image" tabindex="0">
        <span class="lite-light-arrow lite-light-left"></span>
      </div>
      <img alt="" />
      <div class="lite-light-next lite-light-button" role="button" aria-label="Next image" tabindex="0">
        <span class="lite-light-arrow lite-light-right"></span>
      </div>
      <div class="lite-light-close lite-light-button" role="button" aria-label="Close lightbox" tabindex="0">
        <span class="lite-light-bar"></span>
        <span class="lite-light-bar"></span>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', lightboxHTML);
}

export function init(options) {
  initLiteLight(options);
}
