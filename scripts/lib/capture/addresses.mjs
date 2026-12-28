/** Addresses without user names, query strings or fragments: those can hold signed links and tokens. */
export function stripAddresses(value, server) {
  if (typeof value === 'string') {
    const local = server ? value.replaceAll(`${server.origin}/${server.token}/files/`, '').replaceAll(`${server.origin}/${server.token}/`, '') : value;
    return local
      .replace(/\b([a-z][a-z\d+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s?#"'<>]*)(?:[?#][^\s"'<>]*)?/gi, '$1$2')
      .replace(/([\w%~)\]-]\.\w{1,8})\?[^\s"'<>]*/g, '$1');
  }
  if (Array.isArray(value)) return value.map(v => stripAddresses(v, server));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripAddresses(v, server)]));
  return value;
}
