export function byId<T extends HTMLElement = HTMLElement>(id: string) { return document.getElementById(id)! as T; }

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(text: string, action: () => void, className = 'button') {
  const node = element('button', className, text);
  node.type = 'button';
  node.onclick = action;
  return node;
}

export function arrange(parent: HTMLElement, children: readonly HTMLElement[]) {
  const retained = new Set(children);
  for (const node of [...parent.children]) if (!retained.has(node as HTMLElement)) node.remove();
  for (let i = 0; i < children.length; i++) {
    if (parent.children[i] !== children[i]) parent.insertBefore(children[i], parent.children[i] ?? null);
  }
}
