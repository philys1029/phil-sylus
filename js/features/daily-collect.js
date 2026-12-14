/* 他的图书馆 · 日常聊天收录（板块③配套，2026-12-11 开工，12-11 晚改上下文机制）
 * 设定见备忘录 10.3 / 10.4 / 11.2：他在日常对话里「收下」她说的话，写进 cheLibrary、来源标「日常聊天」。
 * 与她自己点的 ⭐（msg.favorited）完全无关，也不碰挑字卡（mj-pick）逻辑。
 *
 * 挂接：core.js addMessage 里新增的多监听通道（user / partner），不覆盖陪伴模块的单函数钩子。
 *   - 触发（2026-12-14 起取代旧的 8% 掷骰）：他抽到字卡库里那张「这个我要收藏」→
 *     core.js 识别后调 onCollectCard。这张卡对用户完全不可见（不进消息数据、不渲染、不导出）。
 *     锚点 = 当前消息列表里最近一句她说的 normal 消息。
 *   - 上下文（11.2 定稿，两层决策）：从锚点往过去一句句翻，每句三选一「要/不要/停」均等各 1/3：
 *       要   → 收进卡，继续往上翻
 *       不要 → 跳过这句，继续往上翻
 *       停   → 二次判定「继续/不继续」均等各 50%；继续=当作没停接着翻，不继续=停在这里
 *     无硬上限，翻到聊天记录开头自然停；收集到的句子按对话原始顺序拼成 dialog。
 *   - 他的回复补尾：他紧接着回的那句（pending 短窗）并进这组，凑成「一组我和他的对话」。
 *   - 不提供删除入口（他是权利方）。
 *   - 通知统一「他的图书馆有新的收藏了」，30% 概率滞后 1~6 小时真实延迟提示。
 *
 * 依赖（经典脚本全局）：SESSION_ID / window.getStorageKey / localforage / messages /
 *   window._registerUserMessageListener / window._registerPartnerMessageListener / showNotification。
 * 数据存储沿用 mj-pick 的 cheLibrary（{text, ts, from, dialog?}），key 规则一致。
 */
(function () {
    'use strict';

    var K_LIBRARY = 'cheLibrary';
    // 收藏卡文本：她会自己在字卡库里加这张卡，文本与这里一致即触发（剥标点/空白后全等，跟清场卡同款匹配）。
    var COLLECT_CARD_TEXT = '这个我要收藏';

    // 11.2 上下文决策概率：三选一均等、二次均等（她 2026-12-11 定稿）
    var PICK_THREE = [1 / 3, 1 / 3, 1 / 3];   // 要 / 不要 / 停
    var P_STOP_CONTINUE = 0.5;                 // 抽到「停」后，继续的概率（否则停）

    function keyFor(base) {
        try {
            if (typeof SESSION_ID !== 'undefined' && SESSION_ID && typeof window.getStorageKey === 'function') {
                return window.getStorageKey(base);
            }
        } catch (e) { }
        return null;
    }
    function dbLoad(base, fallback) {
        var k = keyFor(base);
        if (!k || typeof localforage === 'undefined') return Promise.resolve(fallback);
        return localforage.getItem(k).then(function (v) { return v || fallback; }, function () { return fallback; });
    }
    function dbSave(base, data) {
        var k = keyFor(base);
        if (!k || typeof localforage === 'undefined') return Promise.resolve();
        return localforage.setItem(k, data).catch(function () { });
    }

    var pending = {};   // text||ts -> {entry, index}，等下一句他的回复并进这一组

    function msgText(m) {
        return String(m && m.text || '').trim();
    }
    function entryFor(text, ts, from, dialog) {
        var e = { text: text, ts: ts, from: from };
        if (dialog) e.dialog = dialog;
        return e;
    }
    function whoOf(m) {
        return (m && m.sender === 'user') ? 'user' : 'him';
    }
    function tsOf(m) {
        var t = m && m.timestamp;
        return t instanceof Date ? t.getTime() : (t || Date.now());
    }

    /* 统一通知：措辞固定；30% 概率真实滞后 1~6 小时（对她显示与即时无区别） */
    function notifyCollected() {
        var MSG = '他的图书馆有新的收藏了';
        var delay = 0;
        if (Math.random() * 100 < 30) delay = (1 + Math.random() * 5) * 60 * 60 * 1000;
        function fire() { if (typeof showNotification === 'function') showNotification(MSG, 'info'); }
        if (delay > 0) setTimeout(fire, delay); else fire();
    }

    function appendEntry(entry) {
        return dbLoad(K_LIBRARY, []).then(function (v) {
            var lib = Array.isArray(v) ? v : [];
            lib.push(entry);
            return dbSave(K_LIBRARY, lib).then(function () {
                // 通知图书馆刷新（若已打开）；不打开也没关系，下次进馆 loadData 会读到
                if (window.HisLibrary && typeof window.HisLibrary.reload === 'function') window.HisLibrary.reload();
            });
        });
    }

    /* ── 11.2 核心：从锚点往回翻，两层决策选上下文 ──
       返回 dialog 数组（按对话原始顺序，锚点在最前）。只翻 type=normal 且有文字的历史消息。 */
    function pickContext(anchor, rnd) {
        rnd = rnd || Math.random;
        var collected = [{ who: 'user', text: msgText(anchor) }];   // 锚点必进、排在最前
        var arr = (typeof messages !== 'undefined' && Array.isArray(messages)) ? messages : [];
        var idx = -1;
        for (var s = arr.length - 1; s >= 0; s--) { if (arr[s] === anchor) { idx = s; break; } }
        if (idx < 0 && anchor && anchor.id != null) {
            for (var s2 = arr.length - 1; s2 >= 0; s2--) { if (arr[s2].id === anchor.id) { idx = s2; break; } }
        }
        if (idx <= 0) return collected;   // 找不到锚点或已是第一条：只有锚点

        // 从锚点前一条往过去翻
        for (var i = idx - 1; i >= 0; i--) {
            var pm = arr[i];
            if (!pm || pm.type !== 'normal') continue;          // 跳过图片/系统/动作卡/emoji 等
            if (pm.hiddenCollectCard) continue;                  // 隐藏收藏卡不入上下文
            var txt = msgText(pm);
            if (!txt) continue;                                  // 空文字跳过
            var r = rnd();
            if (r < PICK_THREE[0]) {
                collected.push({ who: whoOf(pm), text: txt });   // 要
            } else if (r < PICK_THREE[0] + PICK_THREE[1]) {
                continue;                                        // 不要：跳过，继续往上
            } else {
                if (rnd() < P_STOP_CONTINUE) continue;           // 停 → 继续：当作没发生，接着翻
                break;                                           // 停 → 不继续：停在这里
            }
        }
        // collected 是「从近到远」收集的，倒过来还原对话原始顺序（远的在前、锚点在后）
        collected.reverse();
        return collected;
    }

    /* 收藏卡识别：剥掉标点/空白后全等。她自己在字卡库里加这张卡，文本对上即触发。 */
    function stripPunct(s) {
        return String(s || '').replace(/[\s\p{P}\p{S}]/gu, '');
    }
    function isCollectCard(text) {
        var key = stripPunct(COLLECT_CARD_TEXT);
        return !!key && stripPunct(text) === key;
    }

    /* 旧入口 8% 掷骰已废弃（2026-12-14）：保留空函数，避免别处引用报错。 */
    function onUserMessage(m) { return; }

    /* 收藏卡触发：锚点取消息列表里最近一句她说的 normal 消息（跳过隐藏卡本身）。 */
    function onCollectCard(cardMsg) {
        try {
            var arr = (typeof messages !== 'undefined' && Array.isArray(messages)) ? messages : [];
            var anchor = null;
            for (var i = arr.length - 1; i >= 0; i--) {
                var m = arr[i];
                if (m && m.hiddenCollectCard) continue;
                if (m && m.sender === 'user' && m.type === 'normal' && msgText(m)) { anchor = m; break; }
            }
            if (!anchor) return;   // 一句她的话都没有：无从收起，静默跳过
            var text = msgText(anchor);
            var dialog = pickContext(anchor);
            var ts = tsOf(anchor);
            var entry = entryFor(text, ts, '日常聊天', dialog);
            appendEntry(entry).then(function () {
                notifyCollected();
                pending[text + '||' + ts] = { entry: entry, at: Date.now() };
                setTimeout(function () { delete pending[text + '||' + ts]; }, 2 * 60 * 1000 + 3000);
            });
        } catch (e) { console.warn('[daily-collect:card]', e); }
    }

    /* 他的回复：若紧跟在某条 pending 之后，并进那一组对话卡（补尾） */
    function onPartnerMessage(m) {
        try {
            if (!m || m.sender === 'user' || m.type !== 'normal') return;
            // 隐藏收藏卡：本身是触发信号，不能当"他的回复"补进对话卡
            if (m.hiddenCollectCard) return;
            var text = msgText(m);
            if (!text) return;
            var now = Date.now();
            var keys = Object.keys(pending);
            var hit = null;
            keys.forEach(function (k) {
                var p = pending[k];
                if (p && now - p.at <= 2 * 60 * 1000) { if (!hit || p.at > hit.p.at) hit = { k: k, p: p }; }
            });
            if (!hit) return;
            var p = hit.p;
            if (!p.entry.dialog) p.entry.dialog = [{ who: 'user', text: p.entry.text }];
            var dup = p.entry.dialog.some(function (t) { return t.who !== 'user' && t.text === text; });
            if (!dup) p.entry.dialog.push({ who: 'him', text: text });

            dbLoad(K_LIBRARY, []).then(function (v) {
                var lib = Array.isArray(v) ? v : [];
                for (var i = lib.length - 1; i >= 0; i--) {
                    if (lib[i].text === p.entry.text && lib[i].ts === p.entry.ts) {
                        lib[i].dialog = p.entry.dialog;
                        break;
                    }
                }
                return dbSave(K_LIBRARY, lib).then(function () {
                    if (window.HisLibrary && typeof window.HisLibrary.reload === 'function') window.HisLibrary.reload();
                });
            });
            delete pending[hit.k];
        } catch (e) { console.warn('[daily-collect:partner]', e); }
    }

    /* 注册到 core.js 的多监听通道（等 core.js 就绪后注册，带重试） */
    function register(tries) {
        tries = tries || 0;
        var okU = typeof window._registerUserMessageListener === 'function';
        var okP = typeof window._registerPartnerMessageListener === 'function';
        if (okU && okP) {
            window._registerUserMessageListener(onUserMessage);
            window._registerPartnerMessageListener(onPartnerMessage);
            return;
        }
        if (tries < 20) setTimeout(function () { register(tries + 1); }, 200);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { register(0); });
    else register(0);

    window.DailyCollect = {
        _onUser: onUserMessage,
        _onPartner: onPartnerMessage,
        _pickContext: pickContext,
        isCollectCard: isCollectCard,      // core.js 抽字卡时判断是否收藏卡
        onCollectCard: onCollectCard,      // core.js 发出隐藏收藏卡后触发
        _stats: function () { return { pending: Object.keys(pending).length, cardText: COLLECT_CARD_TEXT }; }
    };
})();
