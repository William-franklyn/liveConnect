// backdrop.js : a photo of a big city behind the page, changing every 30 minutes.
//
// The picture is worked out from the clock, not from when you opened the page.
// So everyone sees the same city at the same moment, and a refresh keeps it.

const MINUTES = 30;
const CITIES = ['new-york', 'london', 'tokyo', 'dubai', 'paris', 'singapore', 'hong-kong', 'shanghai', 'sydney', 'chicago'];

const layer = document.createElement('div');
layer.id = 'backdrop';
layer.setAttribute('aria-hidden', 'true');
document.body.prepend(layer);

let showing = '';
async function update() {
  const city = CITIES[Math.floor(Date.now() / (MINUTES * 60_000)) % CITIES.length];
  // Phones get their own tall crop: the landmark stays in view and it is a
  // much smaller download.
  const file = `/cities/${city}${innerHeight > innerWidth ? '-phone' : ''}.webp`;
  if (file === showing) return;
  showing = file;
  const img = new Image();
  img.alt = '';
  img.src = file;
  try { await img.decode(); } catch { showing = ''; return; } // keep the old one and try again later
  if (file !== showing) return;
  layer.append(img);
  img.animate([{ opacity: 0 }, { opacity: 1 }], { duration: layer.children.length > 1 ? 1500 : 300 }).finished
    .finally(() => { while (layer.firstChild !== img) layer.firstChild.remove(); });
  const label = document.getElementById('city');
  if (label) label.textContent = city.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}
update();
setInterval(update, 15_000);
addEventListener('resize', update);
