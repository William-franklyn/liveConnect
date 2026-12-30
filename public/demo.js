const org = await (await fetch('/api/config')).json();
document.title = org.name;
document.getElementById('title').textContent = org.demo?.title || org.name;
document.getElementById('text').textContent = org.demo?.text || '';
