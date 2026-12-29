const root = document.documentElement, $ = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)];

// The recording. The page takes its colour from the song that's playing, as the app's lyrics do.
// Times are where each song starts in demo.mp4; colours are in styles.css under [data-song].
const film = $('#film'), starts = [0, 8.5, 18.88], picks = all('.songs button'), play = $('#play');
if (film) {
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches || navigator.connection?.saveData;
  let running = false, seen = false, pending = null, watching = false, auto = !calm;
  const show = (i) => { root.dataset.song = i; picks.forEach((b, n) => b.setAttribute('aria-pressed', n === i)); };
  const label = () => { root.dataset.film = running ? 'on' : 'off'; play.setAttribute('aria-label', running ? 'Pause the recording' : 'Play the recording'); };
  const start = () => { running = true; label(); film.play().catch(() => { running = film.paused ? false : running; label(); }); };
  const pause = () => { running = false; film.pause(); label(); };
  const at = () => starts.findLastIndex((s) => film.currentTime >= s - 0.05);
  const pick = (i) => {
    i = (i + starts.length) % starts.length;
    show(i);
    pending = i;
    auto = true;
    if (film.readyState) { film.currentTime = starts[i] + 0.02; pending = null; } else film.load();
    start();
  };
  film.addEventListener('loadedmetadata', () => { if (pending !== null) { film.currentTime = starts[pending] + 0.02; pending = null; } });
  const watch = () => { if (pending === null && !film.seeking) show(Math.max(0, at())); watching = running; if (watching) requestAnimationFrame(watch); };
  film.addEventListener('playing', () => { if (!watching) watch(); });
  play.onclick = () => { auto = !running; running ? pause() : start(); };
  picks.forEach((b, i) => (b.onclick = () => pick(i)));
  // J and K move between songs only while the recording is on screen and playing, so pausing it turns them off.
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || !seen || !running) return;
    if (e.key === 'j') pick(at() + 1);
    if (e.key === 'k') pick(at() - 1);
  });
  // It loads after the rest of the page, stops while off screen, and waits for a click if motion or data is to be saved.
  const eye = new IntersectionObserver(([x]) => {
    seen = x.isIntersecting;
    if (seen && auto) start();
    else if (!seen && running) pause();
  }, { threshold: 0.15 });
  label();
  const begin = () => eye.observe(film);
  document.readyState === 'complete' ? begin() : addEventListener('load', begin);
}

// Keys light up while they're held.
const caps = all('[data-key]');
addEventListener('keydown', (e) => { if (!e.metaKey && !e.ctrlKey && !e.altKey) caps.forEach((k) => k.dataset.key === e.key.toLowerCase() && k.classList.add('down')); });
for (const type of ['keyup', 'blur']) addEventListener(type, (e) => caps.forEach((k) => (type === 'blur' || k.dataset.key === e.key.toLowerCase()) && k.classList.remove('down')));

// The verse: the line nearest the middle of the screen is the one being sung.
const lines = all('#verse li');
if (lines.length) {
  let due = false;
  const sing = () => {
    due = false;
    const mid = innerHeight * 0.55;
    let now = -1;
    lines.forEach((l, i) => { if (l.getBoundingClientRect().top < mid) now = i; });
    lines.forEach((l, i) => (l.className = i === now ? 'now' : i < now ? 'sung' : 'next'));
  };
  addEventListener('scroll', () => { if (!due) { due = true; requestAnimationFrame(sing); } }, { passive: true });
  addEventListener('resize', sing);
  sing();
}

// Copying, sending to a Mac, and going to the steps once a download has started.
const said = $('#said');
for (const b of all('[data-copy]')) b.onclick = async () => {
  const code = document.getElementById(b.dataset.copy);
  try { await navigator.clipboard.writeText(code.textContent); b.textContent = 'Copied'; said.textContent = 'Copied'; } catch {
    getSelection().selectAllChildren(code); b.textContent = 'Press ⌘C';
  }
  setTimeout(() => { b.textContent = 'Copy'; said.textContent = ''; }, 2000);
};
for (const b of all('[data-send]')) b.onclick = () => {
  const url = $('link[rel=canonical]').href, title = 'ytspot for Mac';
  if (navigator.share) navigator.share({ title, url }).catch(() => {});
  else location.href = `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(url)}`;
};
$('.hero [data-track=download_click]')?.addEventListener('click', () => setTimeout(() => $('#zip').scrollIntoView(), 400));
