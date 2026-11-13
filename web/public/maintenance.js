// The back door on the closed page: tap the corners top left, top right, bottom right, bottom left, bottom right,
// top right, top left, and a code box appears. The code is checked by /api/unlock, which sets the pass cookie that
// makes vercel.json serve the app. A wrong tap, or a pause of more than five seconds, starts the sequence over.
(function () {
  var SEQUENCE = ['tl', 'tr', 'br', 'bl', 'br', 'tr', 'tl'];
  var step = 0;
  var last = 0;
  var form = document.querySelector('.pass');
  var input = form.querySelector('input');

  // Counted on pointerdown, not click: iPad Safari can drop or delay the click on an invisible button near the screen
  // edge, and a quick second tap on the same corner can be eaten as a double-tap. One pointer event per tap is
  // reliable for touch, pen and mouse alike.
  function tap(corner) {
    var now = Date.now();
    if (now - last > 5000) step = 0;
    last = now;
    if (corner === SEQUENCE[step]) step += 1;
    else step = corner === SEQUENCE[0] ? 1 : 0;
    if (step === SEQUENCE.length) {
      step = 0;
      form.hidden = false;
      input.value = '';
      input.focus();
    }
  }
  document.querySelectorAll('.corner').forEach(function (button) {
    var corner = button.getAttribute('data-corner');
    if (window.PointerEvent) {
      button.addEventListener('pointerdown', function (event) {
        if (event.button > 0) return;
        event.preventDefault();
        tap(corner);
      });
    } else {
      button.addEventListener('touchstart', function (event) { event.preventDefault(); tap(corner); }, { passive: false });
      button.addEventListener('mousedown', function () { tap(corner); });
    }
    // iOS opens the keyboard only for a focus made in a click, so the last tap's click focuses the box again.
    button.addEventListener('click', function () {
      if (!form.hidden && document.activeElement !== input) input.focus();
    });
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var code = input.value;
    if (!code) return;
    fetch('/api/unlock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ code: code }),
    })
      .then(function (response) {
        if (response.ok) {
          window.location.reload();
          return;
        }
        input.value = '';
        form.classList.remove('wrong');
        void form.offsetWidth;
        form.classList.add('wrong');
      })
      .catch(function () {
        form.classList.add('wrong');
      });
  });

  input.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      form.hidden = true;
      input.value = '';
    }
  });
})();
