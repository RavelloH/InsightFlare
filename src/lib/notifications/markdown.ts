/** Also takes the meaning from mentions and from links that hide their address. */
export const escapeMarkdown = (value: string) =>
  value.replace(/[\\`*_~|<>[\]#]/g, "\\$&");
