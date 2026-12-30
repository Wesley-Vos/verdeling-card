const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const toColor = (c) => !c ? 'var(--primary-color)'
  : /^(#|rgb|hsl|var)/.test(c) ? c : `var(--${c}-color)`;

const PERIODS = {
  today: ['Vandaag', { calendar: { period: 'day' } }],
  yesterday: ['Gisteren', { calendar: { period: 'day', offset: -1 } }],
  week: ['Deze week', { calendar: { period: 'week' } }],
  last_week: ['Vorige week', { calendar: { period: 'week', offset: -1 } }],
  month: ['Deze maand', { calendar: { period: 'month' } }],
  last_month: ['Vorige maand', { calendar: { period: 'month', offset: -1 } }],
  year: ['Dit jaar', { calendar: { period: 'year' } }],
  last_24h: ['Laatste 24 uur', { rolling_window: { duration: { hours: 24 } } }],
  last_7d: ['Laatste 7 dagen', { rolling_window: { duration: { days: 7 } } }],
  last_30d: ['Laatste 30 dagen', { rolling_window: { duration: { days: 30 } } }],
};

class VerdelingCard extends HTMLElement {
  static getConfigForm() {
    const labels = {
      title: 'Titel', show_title: 'Titel en totaal tonen', entities: 'Entiteiten',
      total_entity: 'Totaal uit entiteit (leeg = optellen)', period: 'Waarde', decimals: 'Decimalen',
    };
    return {
      schema: [
        { name: 'title', selector: { text: {} } },
        { name: 'show_title', default: true, selector: { boolean: {} } },
        { name: 'period', default: 'state', selector: { select: { mode: 'dropdown', options: [
          { value: 'state', label: 'Huidige waarde' },
          ...Object.entries(PERIODS).map(([value, [label]]) => ({ value, label: `Verandering: ${label.toLowerCase()}` })),
        ] } } },
        { name: 'entities', selector: { object: {
          multiple: true, label_field: 'name', description_field: 'entity',
          fields: {
            entity: { label: 'Entiteit', required: true, selector: { entity: {} } },
            name: { label: 'Naam', selector: { text: {} } },
            color: { label: 'Kleur', selector: { ui_color: {} } },
          },
        } } },
        { name: 'total_entity', selector: { entity: {} } },
        { name: 'decimals', default: 2, selector: { number: { min: 0, max: 3, mode: 'box' } } },
      ],
      computeLabel: (s) => labels[s.name],
    };
  }

  static getStubConfig() {
    return { title: 'Kosten vandaag', show_title: true, entities: [] };
  }

  setConfig(config) {
    if (config.entities && !Array.isArray(config.entities)) {
      throw new Error('entities moet een lijst zijn');
    }
    this._config = config;
    this._key = null;
    this._stats = {};
    this._fetched = 0;
    this._request = (this._request || 0) + 1;
    if (!this.shadowRoot) {
      this.attachShadow({ mode: 'open' });
    }
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._fetch();
    this._render();
  }

  // Haalt de 'change' van de sum op, hooguit eens per minuut.
  async _fetch() {
    const period = PERIODS[this._config?.period];
    if (!period || !this._hass || Date.now() - this._fetched < 60000) return;
    this._fetched = Date.now();
    const request = ++this._request;
    const ids = [...(this._config.entities || []).map((e) => e?.entity), this._config.total_entity];
    const results = await Promise.all([...new Set(ids.filter(Boolean))].map(async (id) => {
      try {
        const r = await this._hass.callWS({
          type: 'recorder/statistic_during_period',
          statistic_id: id,
          types: ['change'],
          ...period[1],
        });
        return [id, r.change];
      } catch (err) {
        console.warn('verdeling-card: geen statistieken voor', id, err);
        return [id, null];
      }
    }));
    if (request !== this._request) return;
    this._stats = Object.fromEntries(results);
    this._render();
  }

  getCardSize() { return 3; }
  getGridOptions() { return { columns: 12, min_columns: 6, rows: 'auto' }; }

  _format(value, unit) {
    const d = this._config.decimals ?? 2;
    const options = { minimumFractionDigits: d, maximumFractionDigits: d };
    const locale = this._hass.locale?.language || 'nl';
    if (unit === '€' || unit === 'EUR') {
      return new Intl.NumberFormat(locale, { ...options, style: 'currency', currency: 'EUR' }).format(value);
    }
    return `${new Intl.NumberFormat(locale, options).format(value)} ${unit}`.trim();
  }

  _read(id) {
    const state = this._hass.states[id];
    const raw = PERIODS[this._config.period] ? this._stats[id] : state?.state;
    const value = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
    return {
      value: Number.isFinite(value) ? value : null,
      unit: state?.attributes.unit_of_measurement || '',
      name: state?.attributes.friendly_name || id || '',
    };
  }

  _render() {
    if (!this._hass || !this._config) return;
    const c = this._config;
    const items = (c.entities || []).filter((e) => e?.entity)
      .map((e) => ({ ...e, ...this._read(e.entity), label: e.name }));
    const total = c.total_entity ? this._read(c.total_entity) : {
      value: items.some((i) => i.value !== null) ? items.reduce((s, i) => s + (i.value ?? 0), 0) : null,
      unit: items[0]?.unit || '',
    };
    const key = JSON.stringify([items, total, this._hass.locale?.language]);
    if (key === this._key) return;
    this._key = key;

    const show = (v, unit) => v === null ? '–' : esc(this._format(v, unit));
    const bar = items.map((i) =>
      `<div style="flex:${Math.max(i.value ?? 0, 0)} 1 0;background:${esc(toColor(i.color))}"></div>`).join('');
    const legend = items.map((i) =>
      `<button data-entity="${esc(i.entity)}"><span style="color:${esc(toColor(i.color))}">●</span> ${esc(i.label || i.name)} ${show(i.value, i.unit)}</button>`).join('');

    this.shadowRoot.innerHTML = `
      <style>
        ha-card { padding: 14px 22px; }
        .header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 8px; }
        button { all: unset; cursor: pointer; }
        button:focus-visible { outline: 2px solid var(--primary-color); border-radius: 4px; }
        .title, .legend { font-size: 13px; color: var(--secondary-text-color); }
        .total { font-size: 17px; font-weight: 500; margin-left: auto; font-variant-numeric: tabular-nums; }
        .bar { display: flex; gap: 2px; height: 8px; margin: 0 0 10px; border-radius: 4px; overflow: hidden; background: var(--divider-color); }
        .legend { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; }
      </style>
      <ha-card>
        ${c.show_title !== false ? `<div class="header">
          <span class="title">${esc(c.title || '')}</span>
          ${items.length ? `<button class="total" data-entity="${esc(c.total_entity || '')}">${show(total.value, total.unit)}</button>` : ''}
        </div>` : ''}
        ${items.length ? `
          <div class="bar">${bar}</div>
          <div class="legend">${legend}</div>`
          : '<div class="legend">Voeg in de editor een entiteit toe.</div>'}
      </ha-card>`;

    this.shadowRoot.querySelectorAll('button[data-entity]').forEach((el) => {
      el.addEventListener('click', () => {
        if (!el.dataset.entity) return;
        this.dispatchEvent(new CustomEvent('hass-more-info', {
          bubbles: true, composed: true, detail: { entityId: el.dataset.entity },
        }));
      });
    });
  }
}

customElements.define('verdeling-card', VerdelingCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: 'verdeling-card',
  name: 'Verdeling',
  description: 'Totaal met verdeelbalk en legenda',
});
