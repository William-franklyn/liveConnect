// nav.js : the one menu for owners and managers. Every page shows the same
// items, with the same names, in the same order. Staff see no menu, because
// they only have their calls.
const ITEMS = [
  ['/admin', 'My calls', 'demo'],
  ['/manage#overview', 'Overview'],
  ['/activity', 'Activity', 'demo'],
  ['/insights#list', 'Conversations', 'demo'],
  ['/insights#insights', 'Insights', 'demo'],
  ['/manage#team', 'Team'],
  ['/manage#log', 'Log'],
  ['/manage#settings', 'Settings and data'],
];
// What an address without a # opens.
const FIRST = { '/manage': '#overview', '/insights': '#list', '/staff': '', '/admin': '' };
const CALLS = 'liveconnect-calls', REST = 'liveconnect-manage';

// account: { managed, me } from /api/me. In the demo there are no accounts yet,
// so only the pages that work with the PIN are shown.
export function drawMenu(account, header) {
  const boss = ['owner', 'manager'].includes(account.me?.access);
  if (account.managed && !boss) return;
  const onCalls = ['/admin', '/staff'].includes(location.pathname);
  const nav = document.createElement('nav');
  nav.id = 'menu';
  nav.setAttribute('aria-label', 'Menu');
  for (const [href, name, demo] of ITEMS) {
    if (!account.managed && !demo) continue;
    const a = document.createElement('a');
    a.href = href;
    a.textContent = name;
    // Calls only ring while "My calls" is open. So it keeps its own tab, and
    // everything else shares a second one.
    if (onCalls && href !== '/admin') a.target = REST;
    if (!onCalls && href === '/admin') a.onclick = (e) => {
      const tab = window.open('', CALLS); // the tab that is already there, without reloading it
      if (!tab) return; // not allowed: follow the link as usual
      e.preventDefault();
      if (tab.location.href === 'about:blank') tab.location.href = '/admin';
      tab.focus();
    };
    nav.append(a);
  }
  window.name = onCalls ? CALLS : REST;
  header.after(nav);
  const mark = () => {
    const here = (location.pathname === '/staff' ? '/admin' : location.pathname) + (location.hash || FIRST[location.pathname] || '');
    for (const a of nav.children) {
      if (a.getAttribute('href') !== here) { a.removeAttribute('aria-current'); continue; }
      a.setAttribute('aria-current', 'page');
      nav.scrollLeft = a.offsetLeft - nav.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2; // on a phone the menu slides
    }
  };
  addEventListener('hashchange', mark);
  new ResizeObserver(mark).observe(nav); // also runs when the page first shows the menu
}
