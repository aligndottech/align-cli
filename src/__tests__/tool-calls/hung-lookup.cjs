// A name lookup that never answers, on any system: like the real one, it holds a thread from Node's pool, and a process that
// ends in the usual way waits for that thread.
require('node:dns').lookup = () => require('node:crypto').pbkdf2('x', 'y', 1e8, 64, 'sha512', () => {});
