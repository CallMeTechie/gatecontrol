'use strict';

const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config/default');
const logger = require('../utils/logger');
const handbook = require('../../public/js/handbook');

const locales = {};

function loadLocales() {
  const i18nDir = path.join(__dirname, '..', 'i18n');

  for (const lang of config.i18n.availableLanguages) {
    const filePath = path.join(i18nDir, `${lang}.json`);
    try {
      const data = fs.readFileSync(filePath, 'utf-8');
      locales[lang] = JSON.parse(data);
      logger.info({ language: lang, keys: Object.keys(locales[lang]).length }, 'Locale loaded');
    } catch (err) {
      logger.warn({ language: lang, error: err.message }, 'Failed to load locale');
      locales[lang] = {};
    }
  }
}

function translate(lang, key, params) {
  const locale = locales[lang] || locales[config.i18n.defaultLanguage] || {};
  let text = locale[key];

  if (text === undefined) {
    const fallback = locales[config.i18n.defaultLanguage] || {};
    text = fallback[key];
  }

  if (text === undefined) {
    return key;
  }

  if (params) {
    for (const [k, v] of Object.entries(params)) {
      // a function: a value with „$&“ or „$1“ (a device name, a room) is put in as it is
      text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), () => String(v));
    }
  }

  return text;
}

function detectLanguage(req) {
  // 1. Session/user preference
  if (req.session && req.session.language) {
    return req.session.language;
  }

  // 2. Query parameter
  if (req.query.lang && config.i18n.availableLanguages.includes(req.query.lang)) {
    return req.query.lang;
  }

  // 3. Accept-Language header
  const acceptLang = req.headers['accept-language'];
  if (acceptLang) {
    const preferred = acceptLang.split(',')
      .map(part => part.split(';')[0].trim().substring(0, 2).toLowerCase())
      .find(lang => config.i18n.availableLanguages.includes(lang));
    if (preferred) return preferred;
  }

  return config.i18n.defaultLanguage;
}

function i18nMiddleware(req, res, next) {
  const lang = detectLanguage(req);
  req.language = lang;
  res.locals.language = lang;
  res.locals.availableLanguages = config.i18n.availableLanguages;
  req.t = (key, params) => translate(lang, key, params);
  res.locals.t = req.t;
  // links into the user guide in the language of the page (topics: public/js/handbook.js)
  res.locals.handbookUrl = (topic) => handbook.url(topic, lang);
  next();
}

/**
 * All strings of `lang` whose key starts with one of `prefixes`, with the
 * default language filling the gaps — for pages that hand a whole block of
 * strings to their script as one JSON island (dashboard.njk).
 */
function stringsWithPrefix(lang, prefixes) {
  const out = {};
  const pick = (locale) => {
    for (const [k, v] of Object.entries(locale || {})) {
      if (out[k] === undefined && prefixes.some((p) => k.startsWith(p))) out[k] = v;
    }
  };
  pick(locales[lang]);
  pick(locales[config.i18n.defaultLanguage]);
  return out;
}

module.exports = { i18nMiddleware, loadLocales, translate, stringsWithPrefix };
