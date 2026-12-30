// widget.js
// The one line a company adds to its website:
//   <script src="https://YOUR-LIVECONNECT-ADDRESS/widget.js" defer></script>
// It adds a "Talk to a human" button that shows whether a person is there now.
(() => {
  const base = new URL(document.currentScript.src).origin;
  const LABEL = {
    now: ['#fff', 'A person is available now'],
    backup: ['#fff', 'On-call staff are available'],
    phone: ['#fff', 'We can alert someone for you'],
    busy: ['#9a9a9a', 'Our team is helping others'],
    none: ['#666', 'Nobody is available right now'],
  };

  const link = document.createElement('a');
  link.href = `${base}/help`;
  link.target = '_blank';
  link.rel = 'noopener';
  Object.assign(link.style, {
    position: 'fixed', right: '20px', bottom: '20px', zIndex: 2147483000, display: 'block',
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
  link.append(title, status);
  document.body.append(link);

  async function refresh() {
    let known = null;
    try {
      known = LABEL[(await (await fetch(`${base}/api/availability`)).json()).status];
    } catch {}
    // If we can't find out, we say nothing. We never guess that someone is there.
    status.style.display = known ? 'flex' : 'none';
    if (known) [dot.style.background, text.textContent] = known;
  }
  refresh();
  setInterval(refresh, 15000);
})();
