// widget.js
// The one line a company adds to its website:
//   <script src="https://YOUR-LIVECONNECT-ADDRESS/widget.js" defer></script>
// It adds a "Talk to a human" button that shows whether a person is there now,
// with their photo and first name if they chose to show them.
(() => {
  const base = new URL(document.currentScript.src).origin;
  const DOT = {
    now: '#fff', backup: '#fff', phone: '#fff', busy: '#9a9a9a', none: '#666',
  };

  const link = document.createElement('a');
  link.href = `${base}/help`;
  link.target = '_blank';
  link.rel = 'noopener';
  Object.assign(link.style, {
    position: 'fixed', right: '20px', bottom: '20px', zIndex: 2147483000, display: 'none',
    alignItems: 'center', gap: '12px',
    padding: '12px 18px', borderRadius: '18px', background: '#000', color: '#fff', textDecoration: 'none',
    font: '600 16px/1.35 system-ui, sans-serif', boxShadow: '0 4px 16px rgba(0,0,0,.22)',
  });
  const title = document.createElement('div');
  title.textContent = 'Talk to a human';
  const status = document.createElement('div');
  Object.assign(status.style, { fontSize: '13px', fontWeight: 400, display: 'none', alignItems: 'center', gap: '7px' });
  const dot = document.createElement('span');
  Object.assign(dot.style, { width: '8px', height: '8px', borderRadius: '50%', flex: 'none' });
  const text = document.createElement('span');
  status.append(dot, text);
  const words = document.createElement('div');
  words.append(title, status);
  const face = document.createElement('img');
  face.alt = '';
  Object.assign(face.style, { width: '48px', height: '48px', borderRadius: '50%', objectFit: 'cover', display: 'none', flex: 'none' });
  face.onerror = () => { face.style.display = 'none'; };
  link.append(face, words);
  document.body.append(link);

  async function refresh() {
    let known = null;
    try {
      known = await (await fetch(`${base}/api/availability`)).json(); // the words come in the company's language
    } catch {}
    // If we can't find out, we say nothing. We never guess that someone is there.
    status.style.display = known ? 'flex' : 'none';
    if (known) {
      dot.style.background = DOT[known.status];
      title.textContent = known.title;
      text.textContent = known.text;
      if (known.photo && face.src !== base + known.photo) face.src = base + known.photo;
    }
    face.style.display = known?.photo ? 'block' : 'none';
    link.style.display = 'flex'; // only now, so nobody sees the wrong language first
  }
  refresh();
  setInterval(refresh, 15000);
})();
