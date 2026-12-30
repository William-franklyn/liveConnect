// backdrop.js : a photo of a big city behind the page, changing every 30 minutes.
//
// The picture is worked out from the clock, not from when you opened the page.
// So everyone sees the same city at the same moment, and a refresh keeps it.

const MINUTES = 30;
// The number is how far down the photo its skyline is, in percent, so a phone
// can keep the buildings in view above the white card.
const CITIES = [['new-york', 62], ['london', 62], ['tokyo', 18], ['dubai', 42], ['paris', 50], ['singapore', 74], ['hong-kong', 50], ['shanghai', 74], ['sydney', 62], ['chicago', 30]];

const layer = document.createElement('div');
layer.id = 'backdrop';
layer.setAttribute('aria-hidden', 'true');
document.body.prepend(layer);

let showing = '';
async function update() {
  const [city, skyline] = CITIES[Math.floor(Date.now() / (MINUTES * 60_000)) % CITIES.length];
  // Phones get their own tall crop: the landmark stays in view and it is a
  // much smaller download.
  const file = `/cities/${city}${innerHeight > innerWidth ? '-phone' : ''}.webp`;
  if (file === showing) return;
  showing = file;
  const img = new Image();
  img.alt = '';
  img.style.objectPosition = `50% ${skyline}%`;
  const loaded = new Promise((ok, no) => { img.onload = ok; img.onerror = no; });
  img.src = file;
  try { await loaded; } catch { console.warn('City photo did not load:', file); showing = ''; return; } // try again later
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
