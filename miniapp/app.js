const LABELS = {
  ru: {
    brand: "Суть дня",
    category: "Раздел",
    source: "Источник",
    topStories: "Главное",
    filters: "Фильтры",
    otherSources: "Другие источники",
    all: "Все",
    readMore: "Читать обзор",
    empty: "Нет новостей по выбранным фильтрам",
    loadError: "Не удалось загрузить дайджест",
    back: "← К ленте",
    openSource: "Читать в источнике →",
    dateFmt: "ru-RU",
  },
  en: {
    brand: "Day Essence",
    category: "Category",
    source: "Source",
    topStories: "Top stories",
    filters: "Filters",
    otherSources: "Other sources",
    all: "All",
    readMore: "Read briefing",
    empty: "No stories match the filters",
    loadError: "Failed to load digest",
    back: "← Back to feed",
    openSource: "Read at source →",
    dateFmt: "en-GB",
  },
};

const TOP_STORY_COUNT = 3;
const LONG_BRIEFING_LIMIT = 10;

/** @typedef {"ru"|"en"} Locale */

/** @type {Locale} */
let locale = "ru";
/** @type {string|null} */
let categoryFilter = null;
/** @type {string|null} */
let sourceFilter = null;
/** @type {number|null} */
let detailIndex = null;
/** @type {import('./data-types.js').DigestPayload|null} */
let digest = null;

const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
  if (tg.themeParams?.bg_color) {
    document.documentElement.style.setProperty("--bg", tg.themeParams.bg_color);
  }
}

/**
 * Parse `ru`, `en`, `ru_i5`, or `en_i9` from start_param / URL.
 * @returns {{ locale: Locale, storyIndex: number|null }}
 */
function parseStartParam(raw) {
  if (!raw) return { locale: null, storyIndex: null };
  const match = String(raw).match(/^(ru|en)(?:_i(\d+))?$/i);
  if (!match) return { locale: null, storyIndex: null };
  const loc = /** @type {Locale} */ (match[1].toLowerCase());
  const storyIndex = match[2] != null ? Number(match[2]) : null;
  return {
    locale: loc,
    storyIndex: Number.isInteger(storyIndex) ? storyIndex : null,
  };
}

function detectLocaleAndStory() {
  const params = new URLSearchParams(window.location.search);
  const fromStory = params.get("story");
  const fromUrlLang = params.get("lang");
  const fromStart = parseStartParam(tg?.initDataUnsafe?.start_param);
  const fromQueryStart = parseStartParam(params.get("startapp"));

  /** @type {Locale} */
  let nextLocale = "en";
  if (fromUrlLang === "ru" || fromUrlLang === "en") nextLocale = fromUrlLang;
  else if (fromStart.locale) nextLocale = fromStart.locale;
  else if (fromQueryStart.locale) nextLocale = fromQueryStart.locale;
  else if (tg?.initDataUnsafe?.user?.language_code?.startsWith("ru")) nextLocale = "ru";

  let storyIndex = null;
  if (fromStory != null && /^\d+$/.test(fromStory)) storyIndex = Number(fromStory);
  else if (fromStart.storyIndex != null) storyIndex = fromStart.storyIndex;
  else if (fromQueryStart.storyIndex != null) storyIndex = fromQueryStart.storyIndex;

  return { locale: nextLocale, storyIndex };
}

function formatDate(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return new Intl.DateTimeFormat(LABELS[locale].dateFmt, {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

function uniqueSorted(values) {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b, locale));
}

function renderLangSwitch() {
  document.querySelectorAll(".lang-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.lang === locale);
    btn.onclick = () => {
      locale = /** @type {Locale} */ (btn.dataset.lang);
      categoryFilter = null;
      sourceFilter = null;
      render();
    };
  });
}

function renderChips(containerId, values, active, onSelect) {
  const container = document.getElementById(containerId);
  container.replaceChildren();

  for (const value of [null, ...values]) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `chip${active === value ? " active" : ""}`;
    chip.setAttribute("aria-pressed", String(active === value));
    chip.textContent = value ?? LABELS[locale].all;
    chip.onclick = () => {
      onSelect(value);
      container.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
    };
    container.appendChild(chip);
  }
}

function storySources(story) {
  return [story.source, ...(story.additionalSources ?? []).map(({ source }) => source)];
}

function filteredStories() {
  if (!digest) return [];
  return digest.stories.filter((story) => {
    if (categoryFilter && story.category[locale] !== categoryFilter) return false;
    if (sourceFilter && !storySources(story).includes(sourceFilter)) return false;
    return true;
  });
}

function showFeed() {
  detailIndex = null;
  document.getElementById("feed").classList.remove("hidden");
  document.getElementById("detail").classList.add("hidden");
  document.getElementById("intro").classList.remove("hidden");
}

function scrollToTop() {
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
  tg?.scrollToTop?.();
}

function storyBriefing(story, index) {
  return index < LONG_BRIEFING_LIMIT ? story.longBody?.[locale]?.trim() : undefined;
}

function renderSourceLink(anchor, link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    anchor.classList.add("hidden");
    return;
  }
  const isArticle = url.protocol === "https:" || url.protocol === "http:";
  anchor.classList.toggle("hidden", !isArticle);
  if (!isArticle) return;
  anchor.href = url.href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.textContent = LABELS[locale].openSource;
}

function showDetail(index) {
  if (!digest || index < 0 || index >= digest.stories.length) {
    showFeed();
    return;
  }
  detailIndex = index;
  const story = digest.stories[index];
  const labels = LABELS[locale];
  const bodyText = storyBriefing(story, index) || story.summary[locale];

  document.getElementById("feed").classList.add("hidden");
  document.getElementById("detail").classList.remove("hidden");
  document.getElementById("intro").classList.add("hidden");

  document.getElementById("detail-back").textContent = labels.back;
  document.getElementById("detail-category").textContent = story.category[locale];
  document.getElementById("detail-source").textContent = story.source;
  document.getElementById("detail-title").textContent = `${index + 1}. ${story.title[locale]}`;

  const bodyEl = document.getElementById("detail-body");
  bodyEl.innerHTML = "";
  for (const para of String(bodyText).split(/\n\n+/).map((p) => p.trim()).filter(Boolean)) {
    const p = document.createElement("p");
    p.textContent = para;
    bodyEl.appendChild(p);
  }

  const link = document.getElementById("detail-link");
  renderSourceLink(link, story.link);
  link.blur();

  const additionalSources = story.additionalSources ?? [];
  const sourcesList = document.getElementById("detail-sources-list");
  document.getElementById("detail-sources-label").textContent = labels.otherSources;
  document.getElementById("detail-sources").classList.toggle("hidden", additionalSources.length === 0);
  sourcesList.replaceChildren();
  for (const { source, link } of additionalSources) {
    const item = document.createElement("li");
    const anchor = document.createElement("a");
    anchor.className = "card-link";
    anchor.href = link;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.textContent = source;
    item.appendChild(anchor);
    sourcesList.appendChild(item);
  }

  requestAnimationFrame(() => {
    scrollToTop();
    document.getElementById("detail-back")?.focus({ preventScroll: true });
  });
}

function renderStories() {
  const top = document.getElementById("top-stories");
  const topList = document.getElementById("top-stories-list");
  const list = document.getElementById("stories");
  const empty = document.getElementById("empty");
  const hasFilters = categoryFilter !== null || sourceFilter !== null;
  const featured = hasFilters ? [] : digest.stories.slice(0, TOP_STORY_COUNT);
  const stories = hasFilters ? filteredStories() : digest.stories.slice(featured.length);

  top.classList.toggle("hidden", featured.length === 0);
  topList.replaceChildren();
  featured.forEach((story, index) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "top-story";
    button.textContent = story.title[locale];
    button.onclick = () => showDetail(index);
    item.appendChild(button);
    topList.appendChild(item);
  });

  list.innerHTML = "";
  empty.classList.toggle("hidden", stories.length + featured.length > 0);

  for (const story of stories) {
    const absoluteIndex = digest.stories.indexOf(story);
    const card = document.createElement("article");
    card.className = "card";
    card.innerHTML = `
      <div class="card-meta">
        <span class="badge">${escapeHtml(story.category[locale])}</span>
        <span class="source">${escapeHtml(story.source)}</span>
      </div>
      <h3 class="card-title">${absoluteIndex + 1}. ${escapeHtml(story.title[locale])}</h3>
      <p class="card-summary">${escapeHtml(story.summary[locale])}</p>
    `;
    if (storyBriefing(story, absoluteIndex)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "card-link";
      button.textContent = `${LABELS[locale].readMore} →`;
      button.onclick = () => showDetail(absoluteIndex);
      card.appendChild(button);
    } else {
      const link = document.createElement("a");
      link.className = "card-link";
      renderSourceLink(link, story.link);
      card.appendChild(link);
    }
    list.appendChild(card);
  }
}

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function render() {
  if (!digest) return;

  const labels = LABELS[locale];
  document.getElementById("brand").textContent = labels.brand;
  document.getElementById("date").textContent = formatDate(digest.date);
  document.getElementById("intro").textContent = digest.intro[locale];
  document.getElementById("top-stories-label").textContent = labels.topStories;
  document.getElementById("filters").classList.remove("hidden");
  document.getElementById("filters-label").textContent = labels.filters;
  document.getElementById("filters-active").textContent =
    [categoryFilter, sourceFilter].filter(Boolean).join(" · ");
  document.getElementById("filter-category-label").textContent = labels.category;
  document.getElementById("filter-source-label").textContent = labels.source;
  document.getElementById("empty").textContent = labels.empty;

  renderLangSwitch();

  const categories = uniqueSorted(digest.stories.map((s) => s.category[locale]));
  const sources = uniqueSorted(digest.stories.flatMap(storySources));

  renderChips("category-filters", categories, categoryFilter, (value) => {
    categoryFilter = value;
    render();
  });

  renderChips("source-filters", sources, sourceFilter, (value) => {
    sourceFilter = value;
    render();
  });

  if (detailIndex != null && detailIndex < digest.stories.length) {
    showDetail(detailIndex);
    return;
  }

  showFeed();
  renderStories();
}

async function loadDigest() {
  const errorEl = document.getElementById("error");
  try {
    const response = await fetch(`data/digest.json?ts=${Date.now()}`);
    if (!response.ok) throw new Error(String(response.status));
    digest = await response.json();
    errorEl.classList.add("hidden");
    render();
  } catch {
    errorEl.textContent = LABELS[locale].loadError;
    errorEl.classList.remove("hidden");
  }
}

document.getElementById("detail-back").onclick = () => {
  showFeed();
  renderStories();
};

const boot = detectLocaleAndStory();
locale = boot.locale;
detailIndex = boot.storyIndex;
loadDigest();
