/**
 * Processos IA — Main Application Logic
 * Documentador de Processos & POPs: a plain-language process description ->
 * a structured Procedimento Operacional Padrão (objective, numbered steps with
 * owner/tool/time, attention points, KPIs, materials) rendered as an assembly
 * manual (numbered stations on a dotted line) + a printable checklist + exports.
 * A per-session library keeps every process generated (retention/moat).
 *
 * BYOK: all AI runs on the user's own key (localStorage, via ApiKeyManager).
 * Nothing is sent to our servers. Backend contact is only the shared n8n gate.
 *
 * Resilience (proven CORs): reasoning:{effort:'low'} on OpenRouter EXCEPT
 * deepseek/* (COR-034/035) + empty-content retry-without-reasoning (COR-035) +
 * auto-reroll once on JSON parse failure (COR-032) + repair ladder + null-string
 * normalizer (COR-015). Init is gate-independent via a MutationObserver (COR-044).
 */
const App = (function () {
  'use strict';

  var wired = false;
  var lib = [];        // generated POPs (newest first)
  var current = null;  // currently shown POP id
  var seq = 0;

  // ---------------- helpers ----------------
  function $(id) { return document.getElementById(id); }
  function clean(v) {
    if (v === null || v === undefined) return '';
    var s = String(v).trim();
    var low = s.toLowerCase();
    if (low === 'null' || low === 'undefined' || low === 'n/a' || low === 'na' || low === '-' || low === '—') return '';
    return s;
  }
  function arr(v) { return Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function normalizeHex(h) {
    h = clean(h).replace(/[^#0-9a-fA-F]/g, '');
    if (h[0] !== '#') h = '#' + h;
    if (/^#[0-9a-fA-F]{3}$/.test(h)) h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
    return /^#[0-9a-fA-F]{6}$/.test(h) ? h.toLowerCase() : '#f26522';
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function slugify(s) { return String(s || 'processo').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'processo'; }

  function toast(msg, isErr) {
    var t = $('toast'); if (!t) return;
    t.textContent = msg; t.className = isErr ? 'show err' : 'show';
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.className = ''; }, isErr ? 4200 : 2400);
  }
  function copyText(str) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(str).then(function () { toast('Copiado ✓'); }, function () { fallbackCopy(str); });
    } else { fallbackCopy(str); }
  }
  function fallbackCopy(str) {
    var ta = document.createElement('textarea'); ta.value = str; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copiado ✓'); } catch (_) { toast('Não foi possível copiar', true); }
    document.body.removeChild(ta);
  }

  function activeKey() { return window.ApiKeyManager ? ApiKeyManager.getActiveKey() : null; }
  function chipVal(groupId) { var g = $(groupId); if (!g) return ''; var a = g.querySelector('.chip.active'); return a ? a.getAttribute('data-val') : ''; }
  function downloadBlob(content, type, filename) {
    var blob = new Blob([content], { type: type });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }

  // ---------------- LLM plumbing (proven COR set) ----------------
  function friendlyHttp(status, body) {
    var detail = '';
    try { var j = JSON.parse(body); detail = (j.error && (j.error.message || j.error)) || j.message || ''; } catch (_) {}
    if (status === 401) return 'Chave inválida ou expirada. Verifique em Gerenciar chaves.';
    if (status === 402) return 'Créditos insuficientes na sua chave. Adicione créditos ou escolha outro modelo.';
    if (status === 403) return 'Acesso negado pelo provedor. ' + (detail || 'Verifique permissões/faturamento da sua chave.');
    if (status === 429) return 'Muitas requisições ou limite atingido. Aguarde alguns segundos e tente de novo.';
    if (status >= 500) return 'O provedor de IA está instável agora. Tente novamente em instantes.';
    return 'Erro do provedor (' + status + ')' + (detail ? ': ' + detail : '') + '.';
  }
  function fetchContent(messages, active, temperature, noReasoning) {
    var model = ApiKeyManager.getModel();
    var url, headers, body;
    if (active.service === 'openrouter') {
      url = 'https://openrouter.ai/api/v1/chat/completions';
      headers = { 'Authorization': 'Bearer ' + active.key, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://processosia.maestrosdaia.com', 'X-Title': 'Processos IA' };
      body = { model: model, messages: messages, temperature: temperature, max_tokens: 12000 };
      var isDeepSeek = model.indexOf('deepseek/') === 0;               // COR-035
      if (!noReasoning && !isDeepSeek) body.reasoning = { effort: 'low' }; // COR-034
    } else if (active.service === 'gemini') {
      return fetchGemini(messages, active, temperature);
    } else {
      url = 'https://api.openai.com/v1/chat/completions';
      headers = { 'Authorization': 'Bearer ' + active.key, 'Content-Type': 'application/json' };
      var oaModel = (model.indexOf('openai/') === 0) ? model.slice(7) : 'gpt-4o';
      body = { model: oaModel, messages: messages, temperature: temperature, max_tokens: 12000 };
    }
    return fetch(url, { method: 'POST', headers: headers, body: JSON.stringify(body) }).then(function (res) {
      return res.text().then(function (txt) {
        if (!res.ok) { var e = new Error(friendlyHttp(res.status, txt)); e.status = res.status; throw e; }
        var data; try { data = JSON.parse(txt); } catch (_) { throw new Error('Resposta inesperada do provedor.'); }
        var choice = (data.choices && data.choices[0]) || {};
        var content = choice.message && choice.message.content;
        if (!content || !String(content).trim()) { var e2 = new Error('Resposta vazia do modelo.'); e2.emptyContent = true; throw e2; }
        return String(content);
      });
    });
  }
  function fetchGemini(messages, active, temperature) {
    var model = ApiKeyManager.getModel();
    var gModel = (model.indexOf('google/') === 0) ? model.slice(7) : 'gemini-2.5-flash';
    var sys = messages.filter(function (m) { return m.role === 'system'; }).map(function (m) { return m.content; }).join('\n\n');
    var contents = messages.filter(function (m) { return m.role !== 'system'; }).map(function (m) {
      return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] };
    });
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + gModel + ':generateContent?key=' + encodeURIComponent(active.key);
    var body = { contents: contents, generationConfig: { temperature: temperature, maxOutputTokens: 12000 } };
    if (sys) body.systemInstruction = { parts: [{ text: sys }] };
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (res) {
      return res.text().then(function (txt) {
        if (!res.ok) { var e = new Error(friendlyHttp(res.status, txt)); e.status = res.status; throw e; }
        var data; try { data = JSON.parse(txt); } catch (_) { throw new Error('Resposta inesperada do provedor.'); }
        var cand = (data.candidates && data.candidates[0]) || {};
        var parts = (cand.content && cand.content.parts) || [];
        var content = parts.map(function (p) { return p.text || ''; }).join('');
        if (!content.trim()) { var e2 = new Error('Resposta vazia do modelo.'); e2.emptyContent = true; throw e2; }
        return content;
      });
    });
  }
  function fetchResilient(messages, active, temperature) {
    return fetchContent(messages, active, temperature, false).catch(function (e) {
      if (e && e.emptyContent && active.service === 'openrouter') return fetchContent(messages, active, temperature, true);
      throw e;
    });
  }
  function stripToObject(s) {
    s = s.replace(/```json/gi, '').replace(/```/g, '');
    var i = s.indexOf('{'), j = s.lastIndexOf('}');
    if (i >= 0 && j > i) s = s.slice(i, j + 1);
    return s.trim();
  }
  function tryParse(s) { try { return JSON.parse(s); } catch (_) { return null; } }
  function repairJSON(raw) {
    var cand = stripToObject(raw);
    var out = tryParse(cand); if (out) return out;
    var c2 = cand.replace(/,(\s*[}\]])/g, '$1');
    out = tryParse(c2); if (out) return out;
    var c3 = c2.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[\x00-\x1f]+/g, ' ');
    out = tryParse(c3); if (out) return out;
    return null;
  }
  function generateJSON(messages, active) {
    return RateLimiter.executeWithLimit('processos-generate', function () {
      return fetchResilient(messages, active, 0.55).then(function (text) {
        var obj = repairJSON(text);
        if (obj) return obj;
        var strict = messages.concat([{ role: 'user', content: 'Sua resposta anterior NÃO era um JSON válido. Responda NOVAMENTE apenas com o objeto JSON pedido, com aspas retas ("), sem markdown, sem comentários e sem texto fora do JSON.' }]);
        return fetchResilient(strict, active, 0.35).then(function (t2) {
          var o2 = repairJSON(t2);
          if (o2) return o2;
          throw new Error('O modelo não devolveu um JSON válido. Tente gerar novamente.');
        });
      });
    });
  }

  // ---------------- prompt ----------------
  function buildMessages(opts) {
    var sys = 'Você é um especialista em GESTÃO DE PROCESSOS e documentação de POPs (Procedimentos Operacionais Padrão) ' +
      'para pequenos negócios, infoprodutores, agências e prestadores de serviço brasileiros. Recebe a descrição de um processo ' +
      'em linguagem natural (às vezes bagunçada) e a transforma num POP CLARO, EXECUTÁVEL e pronto para delegar a outra pessoa. ' +
      'Você quebra o processo em etapas na ordem correta, define quem faz cada etapa, com qual ferramenta e em quanto tempo, ' +
      'e antecipa erros comuns. Nunca inventa ferramentas ou dados específicos que o usuário não deu — quando não souber, ' +
      'use papéis genéricos (ex.: "Responsável", "Atendente") e deixe a ferramenta como "" . ' +
      'Responda SEMPRE em português do Brasil e SOMENTE com JSON válido.';

    var detalhe = opts.detail || 'Padrão';
    var faixa = detalhe === 'Enxuto' ? '4 a 6' : (detalhe === 'Detalhado' ? '8 a 12' : '6 a 9');

    var user = 'Documente o processo abaixo como um POP.\n\n' +
      'PROCESSO (descrição do usuário):\n"' + opts.proc + '"\n\n' +
      (clean(opts.area) ? 'ÁREA/SETOR: ' + clean(opts.area) + '.\n' : '') +
      (clean(opts.owner) ? 'RESPONSÁVEL PRINCIPAL sugerido: ' + clean(opts.owner) + '.\n' : '') +
      (clean(opts.tools) ? 'FERRAMENTAS que o usuário usa (use SÓ estas quando fizer sentido; não invente outras): ' + clean(opts.tools) + '.\n' : '') +
      'NÍVEL DE DETALHE: ' + detalhe + ' — gere de ' + faixa + ' etapas.\n\n' +
      'Devolva um objeto JSON com EXATAMENTE estes campos:\n' +
      '- titulo: nome claro e curto do POP (ex.: "Onboarding de novo cliente")\n' +
      '- area: a área/setor (use a informada, ou infira uma curta)\n' +
      '- objetivo: 1 frase — para que serve este processo\n' +
      '- resultado_esperado: 1 frase — o que fica pronto quando o processo termina bem\n' +
      '- frequencia: quando/com que frequência o processo roda (ex.: "A cada novo cliente", "Semanal") ou ""\n' +
      '- responsavel_geral: papel responsável pelo processo como um todo (ex.: "Analista de CS")\n' +
      '- materiais: array de strings — insumos/ferramentas/acessos necessários ANTES de começar (pode ser [])\n' +
      '- etapas: array na ORDEM de execução; cada etapa é um objeto:\n' +
      '    { "titulo": frase de ação curta (ex.: "Enviar contrato para assinatura"),\n' +
      '      "descricao": 1-3 frases explicando COMO fazer,\n' +
      '      "responsavel": papel de quem executa (ex.: "Vendedor", "Responsável"),\n' +
      '      "ferramenta": ferramenta usada nesta etapa (ou ""),\n' +
      '      "tempo": estimativa curta (ex.: "10 min", "1 dia") ou "",\n' +
      '      "atencao": ponto de atenção/erro comum DESTA etapa (ou "") }\n' +
      '- pontos_atencao: array de strings — erros comuns e cuidados gerais do processo (3 a 6)\n' +
      '- indicadores: array de strings — 2 a 4 indicadores simples para medir se o processo vai bem (ex.: "Tempo médio até o kickoff")\n\n' +
      'Regras: linguagem simples e direta (quem lê vai EXECUTAR); verbos no infinitivo nos títulos das etapas; ' +
      'não use markdown dentro dos textos; não invente números; se algo não se aplica, use "" ou [].\n\n' +
      'Formato EXATO (apenas JSON, sem texto fora):\n' +
      '{"titulo":"","area":"","objetivo":"","resultado_esperado":"","frequencia":"","responsavel_geral":"","materiais":[""],' +
      '"etapas":[{"titulo":"","descricao":"","responsavel":"","ferramenta":"","tempo":"","atencao":""}],' +
      '"pontos_atencao":[""],"indicadores":[""]}';

    return [{ role: 'system', content: sys }, { role: 'user', content: user }];
  }

  function normalize(obj, opts) {
    obj = obj || {};
    var etapas = arr(obj.etapas).map(function (e) {
      e = e || {};
      return {
        titulo: clean(e.titulo),
        descricao: clean(e.descricao),
        responsavel: clean(e.responsavel),
        ferramenta: clean(e.ferramenta),
        tempo: clean(e.tempo),
        atencao: clean(e.atencao)
      };
    }).filter(function (e) { return e.titulo || e.descricao; });

    seq += 1;
    return {
      id: 'pop' + seq,
      code: 'POP-' + pad2(lib.length + 1),
      titulo: clean(obj.titulo) || clean(opts.proc).slice(0, 60) || 'Processo',
      area: clean(obj.area) || clean(opts.area) || '',
      objetivo: clean(obj.objetivo),
      resultado: clean(obj.resultado_esperado),
      frequencia: clean(obj.frequencia),
      respGeral: clean(obj.responsavel_geral) || clean(opts.owner) || '',
      materiais: arr(obj.materiais).map(clean).filter(Boolean),
      etapas: etapas,
      atencao: arr(obj.pontos_atencao).map(clean).filter(Boolean),
      indicadores: arr(obj.indicadores).map(clean).filter(Boolean),
      brand: normalizeHex(opts.brand),
      when: new Date()
    };
  }

  // ---------------- render ----------------
  function factHTML(label, val) { return val ? '<span class="fact"><b>' + esc(label) + ':</b> ' + esc(val) + '</span>' : ''; }

  function stationHTML(e, i) {
    var facts = '';
    if (e.responsavel) facts += '<span class="fact who"><b>Quem:</b> ' + esc(e.responsavel) + '</span>';
    facts += factHTML('Ferramenta', e.ferramenta);
    facts += factHTML('Tempo', e.tempo);
    return '' +
      '<li class="station">' +
        '<div class="station-badge">' + pad2(i + 1) + '</div>' +
        '<div class="station-card">' +
          '<p class="station-title">' + esc(e.titulo || ('Etapa ' + (i + 1))) + '</p>' +
          (e.descricao ? '<p class="station-desc">' + esc(e.descricao) + '</p>' : '') +
          (facts ? '<div class="station-facts">' + facts + '</div>' : '') +
          (e.atencao ? '<div class="station-warn"><b>Atenção:</b> ' + esc(e.atencao) + '</div>' : '') +
        '</div>' +
      '</li>';
  }

  function popHTML(p) {
    var meta = '';
    meta += factHTML('Código', p.code);
    if (p.area) meta += '<span class="pop-tag"><b>Área:</b> ' + esc(p.area) + '</span>';
    if (p.respGeral) meta += '<span class="pop-tag"><b>Responsável:</b> ' + esc(p.respGeral) + '</span>';
    if (p.frequencia) meta += '<span class="pop-tag"><b>Frequência:</b> ' + esc(p.frequencia) + '</span>';
    meta += '<span class="pop-tag"><b>Etapas:</b> ' + p.etapas.length + '</span>';

    var obj = '';
    if (p.objetivo) obj += '<span class="lbl">Objetivo</span><p>' + esc(p.objetivo) + '</p>';
    if (p.resultado) obj += '<span class="lbl">Resultado esperado</span><p>' + esc(p.resultado) + '</p>';

    var materiais = p.materiais.length ? (
      '<span class="pop-section-label">Antes de começar</span>' +
      '<div class="pop-block"><ul class="pop-list">' +
        p.materiais.map(function (m) { return '<li>' + esc(m) + '</li>'; }).join('') +
      '</ul></div>') : '';

    var stations = '<span class="pop-section-label">Passo a passo</span>' +
      '<ol class="stations">' + p.etapas.map(stationHTML).join('') + '</ol>';

    var atencao = p.atencao.length ? (
      '<span class="pop-section-label">Pontos de atenção</span>' +
      '<div class="pop-block"><ul class="pop-list warns">' +
        p.atencao.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') +
      '</ul></div>') : '';

    var kpis = p.indicadores.length ? (
      '<span class="pop-section-label">Indicadores</span>' +
      '<div class="pop-block"><ul class="pop-list">' +
        p.indicadores.map(function (k) { return '<li>' + esc(k) + '</li>'; }).join('') +
      '</ul></div>') : '';

    var check = '<span class="pop-section-label">Checklist de execução</span>' +
      '<div class="pop-check">' +
        p.etapas.map(function (e) {
          return '<div class="check-item"><span class="check-box"></span><span class="check-text">' + esc(e.titulo) + '</span></div>';
        }).join('') +
      '</div>';

    return '' +
      '<article class="pop-doc" style="--bd:' + p.brand + '">' +
        '<div class="pop-headband"></div>' +
        '<div class="pop-head">' +
          '<span class="pop-code">' + esc(p.code) + '</span>' +
          '<h2 class="pop-title">' + esc(p.titulo) + '</h2>' +
          '<div class="pop-meta">' + meta + '</div>' +
        '</div>' +
        (obj ? '<div class="pop-obj">' + obj + '</div>' : '') +
        materiais + stations + atencao + kpis + check +
        '<div class="pop-foot"><span>PROCESSOS IA · MAESTROS DA IA</span><span>Gerado em ' + p.when.toLocaleDateString('pt-BR') + '</span></div>' +
      '</article>';
  }

  function renderLibSelect() {
    var sel = $('lib-select'); if (!sel) return;
    if (lib.length <= 1) { sel.style.display = 'none'; return; }
    sel.style.display = '';
    sel.innerHTML = lib.map(function (p) {
      return '<option value="' + p.id + '"' + (p.id === current ? ' selected' : '') + '>' + esc(p.code + ' · ' + p.titulo) + '</option>';
    }).join('');
  }

  function render() {
    var view = $('pop-view'), empty = $('empty-state'), acts = $('manual-actions');
    var p = lib.filter(function (x) { return x.id === current; })[0];
    if (!p) { view.style.display = 'none'; empty.style.display = 'flex'; acts.style.display = 'none'; return; }
    empty.style.display = 'none'; view.style.display = 'block'; acts.style.display = 'flex';
    view.innerHTML = popHTML(p);
    renderLibSelect();
  }

  // ---------------- exports ----------------
  function currentPop() { return lib.filter(function (x) { return x.id === current; })[0]; }

  function popToText(p) {
    var L = [];
    L.push(p.code + ' — ' + p.titulo);
    if (p.area) L.push('Área: ' + p.area);
    if (p.respGeral) L.push('Responsável: ' + p.respGeral);
    if (p.frequencia) L.push('Frequência: ' + p.frequencia);
    if (p.objetivo) L.push('\nObjetivo: ' + p.objetivo);
    if (p.resultado) L.push('Resultado esperado: ' + p.resultado);
    if (p.materiais.length) { L.push('\nAntes de começar:'); p.materiais.forEach(function (m) { L.push('  - ' + m); }); }
    L.push('\nPasso a passo:');
    p.etapas.forEach(function (e, i) {
      L.push('  ' + pad2(i + 1) + '. ' + e.titulo);
      if (e.descricao) L.push('      ' + e.descricao);
      var meta = [];
      if (e.responsavel) meta.push('Quem: ' + e.responsavel);
      if (e.ferramenta) meta.push('Ferramenta: ' + e.ferramenta);
      if (e.tempo) meta.push('Tempo: ' + e.tempo);
      if (meta.length) L.push('      [' + meta.join(' · ') + ']');
      if (e.atencao) L.push('      Atenção: ' + e.atencao);
    });
    if (p.atencao.length) { L.push('\nPontos de atenção:'); p.atencao.forEach(function (a) { L.push('  - ' + a); }); }
    if (p.indicadores.length) { L.push('\nIndicadores:'); p.indicadores.forEach(function (k) { L.push('  - ' + k); }); }
    L.push('\nChecklist:');
    p.etapas.forEach(function (e) { L.push('  [ ] ' + e.titulo); });
    L.push('\n— Gerado por Processos IA · Maestros da IA');
    return L.join('\n');
  }

  function popToHTMLDoc(p) {
    var bd = p.brand;
    var rows = p.etapas.map(function (e, i) {
      var meta = [];
      if (e.responsavel) meta.push('<b>Quem:</b> ' + esc(e.responsavel));
      if (e.ferramenta) meta.push('<b>Ferramenta:</b> ' + esc(e.ferramenta));
      if (e.tempo) meta.push('<b>Tempo:</b> ' + esc(e.tempo));
      return '<tr>' +
        '<td class="n">' + pad2(i + 1) + '</td>' +
        '<td><div class="st">' + esc(e.titulo) + '</div>' +
          (e.descricao ? '<div class="sd">' + esc(e.descricao) + '</div>' : '') +
          (meta.length ? '<div class="sm">' + meta.join(' &nbsp;·&nbsp; ') + '</div>' : '') +
          (e.atencao ? '<div class="sw">⚠ ' + esc(e.atencao) + '</div>' : '') +
        '</td></tr>';
    }).join('');
    var listBlock = function (title, items, warn) {
      if (!items.length) return '';
      return '<h3>' + esc(title) + '</h3><ul' + (warn ? ' class="w"' : '') + '>' + items.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
    };
    var check = '<h3>Checklist de execução</h3><ul class="chk">' + p.etapas.map(function (e) { return '<li>' + esc(e.titulo) + '</li>'; }).join('') + '</ul>';
    var metaLine = [p.area && ('Área: ' + esc(p.area)), p.respGeral && ('Responsável: ' + esc(p.respGeral)), p.frequencia && ('Frequência: ' + esc(p.frequencia))].filter(Boolean).join(' &nbsp;|&nbsp; ');

    return '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>' + esc(p.code + ' — ' + p.titulo) + '</title><style>' +
      '*{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1c1a17;line-height:1.55;max-width:820px;margin:0 auto;padding:40px 28px;background:#fff}' +
      '.band{height:8px;background:' + bd + ';border-radius:4px;margin-bottom:18px}' +
      '.code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;letter-spacing:.14em;color:' + bd + ';font-weight:700;text-transform:uppercase}' +
      'h1{font-size:26px;margin:6px 0 8px;line-height:1.15}' +
      '.meta{font-size:13px;color:#4a453c;margin-bottom:16px}' +
      '.obj{background:#f7f4ee;border:1px solid #e6e0d3;border-radius:8px;padding:14px 16px;margin:0 0 22px}' +
      '.obj p{margin:0 0 8px}.obj p:last-child{margin:0}.obj b{color:#1c1a17}' +
      'h3{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:' + bd + ';border-bottom:2px solid ' + bd + ';padding-bottom:5px;margin:26px 0 12px}' +
      'table{width:100%;border-collapse:collapse}td{vertical-align:top;padding:11px 8px;border-bottom:1px solid #ece7db}' +
      'td.n{font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:700;color:#fff;background:' + bd + ';width:34px;text-align:center;border-radius:6px;border-bottom:0}' +
      '.st{font-weight:700;font-size:15px}.sd{color:#4a453c;font-size:14px;margin-top:3px}' +
      '.sm{font-size:12.5px;color:#6b6559;margin-top:6px}.sm b{color:#1c1a17}' +
      '.sw{font-size:13px;color:#8a4b12;background:#fdf1e8;border-left:3px solid ' + bd + ';padding:6px 10px;margin-top:8px;border-radius:0 4px 4px 0}' +
      'ul{margin:6px 0 0;padding-left:22px}li{margin:5px 0}ul.w li::marker{color:' + bd + '}' +
      'ul.chk{list-style:none;padding:0}ul.chk li{padding:8px 0 8px 30px;position:relative;border-bottom:1px dashed #e6e0d3}' +
      'ul.chk li::before{content:"";position:absolute;left:2px;top:9px;width:16px;height:16px;border:2px solid #7a756a;border-radius:4px}' +
      '.foot{margin-top:34px;padding-top:14px;border-top:1px solid #e6e0d3;font-size:12px;color:#8a8577;display:flex;justify-content:space-between;font-family:ui-monospace,Menlo,Consolas,monospace}' +
      '@media print{body{padding:0}.foot{position:static}}' +
      '</style></head><body>' +
      '<div class="band"></div>' +
      '<div class="code">' + esc(p.code) + '</div>' +
      '<h1>' + esc(p.titulo) + '</h1>' +
      (metaLine ? '<div class="meta">' + metaLine + '</div>' : '') +
      ((p.objetivo || p.resultado) ? '<div class="obj">' + (p.objetivo ? '<p><b>Objetivo:</b> ' + esc(p.objetivo) + '</p>' : '') + (p.resultado ? '<p><b>Resultado esperado:</b> ' + esc(p.resultado) + '</p>' : '') + '</div>' : '') +
      listBlock('Antes de começar', p.materiais, false) +
      '<h3>Passo a passo</h3><table><tbody>' + rows + '</tbody></table>' +
      listBlock('Pontos de atenção', p.atencao, true) +
      listBlock('Indicadores', p.indicadores, false) +
      check +
      '<div class="foot"><span>PROCESSOS IA · MAESTROS DA IA</span><span>' + p.when.toLocaleDateString('pt-BR') + '</span></div>' +
      '</body></html>';
  }

  function checklistToHTML(p) {
    var bd = p.brand;
    return '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Checklist — ' + esc(p.titulo) + '</title><style>' +
      'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1c1a17;max-width:640px;margin:0 auto;padding:40px 28px}' +
      '.code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;letter-spacing:.14em;color:' + bd + ';font-weight:700;text-transform:uppercase}' +
      'h1{font-size:22px;margin:6px 0 20px}' +
      'ul{list-style:none;padding:0;margin:0}li{padding:12px 0 12px 34px;position:relative;border-bottom:1px dashed #e6e0d3;font-size:15px}' +
      'li::before{content:"";position:absolute;left:0;top:12px;width:18px;height:18px;border:2px solid ' + bd + ';border-radius:4px}' +
      '.foot{margin-top:26px;font-size:12px;color:#8a8577;font-family:ui-monospace,Menlo,Consolas,monospace}' +
      '</style></head><body><div class="code">' + esc(p.code) + '</div><h1>' + esc(p.titulo) + ' — Checklist</h1><ul>' +
      p.etapas.map(function (e) { return '<li>' + esc(e.titulo) + '</li>'; }).join('') +
      '</ul><div class="foot">Processos IA · Maestros da IA</div></body></html>';
  }

  function exportPop() { var p = currentPop(); if (!p) return; downloadBlob(popToHTMLDoc(p), 'text/html', p.code.toLowerCase() + '-' + slugify(p.titulo) + '.html'); toast('POP baixado ✓'); }
  function exportCheck() { var p = currentPop(); if (!p) return; downloadBlob(checklistToHTML(p), 'text/html', 'checklist-' + slugify(p.titulo) + '.html'); toast('Checklist baixado ✓'); }
  function copyPop() { var p = currentPop(); if (!p) return; copyText(popToText(p)); }

  // ---------------- generate ----------------
  function generate() {
    var proc = clean($('proc-input').value);
    if (!proc) { showErr('Descreva o processo que você quer documentar.'); return; }
    if (proc.length < 12) { showErr('Dê um pouco mais de contexto sobre o processo (o que é, do início ao fim).'); return; }
    var active = activeKey();
    if (!active) { showErr('Configure sua chave de API primeiro (ícone de chave no topo).'); return; }

    var opts = {
      proc: proc,
      area: $('area-input').value,
      owner: $('owner-input').value,
      tools: $('tools-input').value,
      detail: chipVal('detail-chips') || 'Padrão',
      brand: $('brand-hex').value || '#f26522'
    };
    setLoading(true); showErr('');
    generateJSON(buildMessages(opts), active).then(function (obj) {
      var pop = normalize(obj, opts);
      if (!pop.etapas.length) { showErr('Não consegui extrair etapas desse texto. Tente descrever o processo com mais detalhe.'); setLoading(false); return; }
      lib.unshift(pop); current = pop.id;
      render();
      setLoading(false);
      toast('POP montado ✓');
      var mv = $('pop-view'); if (mv && window.innerWidth <= 920) mv.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }).catch(function (e) {
      setLoading(false); showErr(e && e.message ? e.message : 'Erro ao gerar. Tente novamente.');
    });
  }
  function setLoading(on) {
    var b = $('generate-btn'); if (!b) return;
    b.disabled = on;
    b.querySelector('.btn-text').style.display = on ? 'none' : 'inline';
    b.querySelector('.btn-loading').style.display = on ? 'inline' : 'none';
  }
  function showErr(msg) {
    var e = $('gen-error'); if (!e) return;
    if (!msg) { e.style.display = 'none'; e.textContent = ''; return; }
    e.textContent = msg; e.style.display = 'block';
  }

  // ---------------- wire ----------------
  function wire() {
    if (wired) return; wired = true;

    if (window.ApiKeyManager && ApiKeyManager.renderModelPicker) ApiKeyManager.renderModelPicker('model-select');

    var chips = $('detail-chips');
    if (chips) chips.querySelectorAll('.chip').forEach(function (c) {
      c.addEventListener('click', function () {
        chips.querySelectorAll('.chip').forEach(function (x) { x.classList.remove('active'); });
        c.classList.add('active');
      });
    });

    var color = $('brand-color'), hex = $('brand-hex');
    if (color && hex) {
      color.addEventListener('input', function () { hex.value = color.value; });
      hex.addEventListener('change', function () { var v = normalizeHex(hex.value); hex.value = v; color.value = v; });
    }

    var gb = $('generate-btn'); if (gb) gb.addEventListener('click', generate);
    var cp = $('copy-btn'); if (cp) cp.addEventListener('click', copyPop);
    var ep = $('export-pop-btn'); if (ep) ep.addEventListener('click', exportPop);
    var ec = $('export-check-btn'); if (ec) ec.addEventListener('click', exportCheck);
    var ls = $('lib-select'); if (ls) ls.addEventListener('change', function () { current = ls.value; render(); });

    var ta = $('proc-input');
    if (ta) ta.addEventListener('keydown', function (e) { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); generate(); } });

    render();
  }

  function init() {
    window.addEventListener('maestria:app-ready', wire);
    if (document.readyState !== 'loading') { maybeWire(); }
    else document.addEventListener('DOMContentLoaded', maybeWire);
    var app = $('app-screen');
    if (app && window.MutationObserver) {
      var mo = new MutationObserver(function () { if (app.classList.contains('active')) wire(); });
      mo.observe(app, { attributes: true, attributeFilter: ['class'] });
    }
  }
  function maybeWire() { var a = $('app-screen'); if (a && a.classList.contains('active')) wire(); }

  return { init: init };
})();

App.init();
