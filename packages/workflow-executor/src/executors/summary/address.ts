// Only where a call or a link goes: a query string is noise to a later step, and rarely meant to be
// read. A hash holding a path is where a front end routed by hash went.
export function addressOf(url: string): string {
  const [beforeHash, hash = ''] = url.split('#', 2);
  const route = /^!?\//.test(hash) ? `#${hash.split('?')[0]}` : '';

  return (
    beforeHash.split('?')[0].replace(/^((?:[a-z][a-z\d+.-]*:)?[\\/]{2,})[^\\/]*@/i, '$1') + route
  );
}

export function originOf(url: string): string {
  return /^([a-z][a-z\d+.-]*:\/\/)?[^/\\#]*/i.exec(addressOf(url))?.[0] ?? '';
}
