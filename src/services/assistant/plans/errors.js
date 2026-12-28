'use strict';

/** Why a step cannot be proposed, run or taken back: i18n assistant.plan.err.<code>, filled with params (text.js make()). */
class PlanError extends Error {
  constructor(code, params) { super(code); this.code = code; this.params = params || {}; }
}

/** An answer of the API: i18n assistant.plan.api.<code>; extra goes into the answer. */
class PlanApiError extends Error {
  constructor(code, extra) { super(code); this.code = code; this.extra = extra || {}; }
}

module.exports = { PlanError, PlanApiError };
