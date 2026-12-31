/* After a refusal the page is new and its fields are empty. This puts back what was typed, in forms marked data-keep. */
for (const form of document.querySelectorAll<HTMLFormElement>('form[data-keep]')) {
  const key = `form ${location.pathname} ${form.dataset.keep}`;
  const typed = sessionStorage.getItem(key);
  sessionStorage.removeItem(key);
  if (typed && document.querySelector('main [role="alert"]'))
    for (const [name, value] of Object.entries(JSON.parse(typed) as Record<string, string>)) {
      const field = form.elements.namedItem(name);
      if (field instanceof RadioNodeList) field.value = value;
      else if (field instanceof HTMLInputElement && field.type === 'checkbox') field.checked = true;
      else if ((field instanceof HTMLInputElement && field.type !== 'hidden') || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement) field.value = value;
    }
  form.addEventListener('submit', () => sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(new FormData(form)))));
}

export {};
