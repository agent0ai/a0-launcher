// The words come from the plugin, so they are only ever set as text.
const values = new URLSearchParams(location.search);
for (const element of document.querySelectorAll('[data-value]')) {
  element.textContent = values.get(element.dataset.value) || '';
  element.hidden = !element.textContent;
}

const verb = values.get('replaces') ? 'update' : 'add';
for (const element of document.querySelectorAll('[data-verb]')) element.hidden = element.dataset.verb !== verb;

const thumbnail = document.querySelector('[data-src=thumbnail]');
if (values.get('thumbnail')) thumbnail.src = values.get('thumbnail');
else thumbnail.hidden = true;

const screenshots = document.getElementById('screenshots');
for (const [index, address] of JSON.parse(values.get('screenshots') || '[]').entries()) {
  const picture = new Image();
  picture.src = address;
  picture.alt = `Screenshot ${index + 1}`;
  screenshots.append(picture);
  screenshots.hidden = false;
}
