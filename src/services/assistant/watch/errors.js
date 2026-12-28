'use strict';

/** An answer of the API: i18n assistant.watch.api.<code>; extra goes into the answer. */
class WatchError extends Error {
  constructor(code, extra) { super(code); this.code = code; this.extra = extra || {}; }
}

module.exports = { WatchError };
