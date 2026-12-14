/* 他的图书馆（板块③）
 * 2026-12-04 开工。读板块①写下的 cheLibrary，团成一间他的私人空间：
 *   门（敲门/求求他/溜进去）→ 九卡 3D 房间 → 药丸来源筛选 / new 角标 / pin 图钉 / 点开看全文与来源时间。
 * 不碰挑字卡任何现有逻辑，只用 localforage 的 cheLibrary 只读数据。
 * 依赖（经典脚本全局）：SESSION_ID、window.getStorageKey、localforage、hideModal/showModal、showNotification。
 * 数据来源：CHAT_APP_V3_<SESSION_ID>_cheLibrary，元素 {text, ts, from}。
 *
 * 窝心程度 / 排序（2026-12-11 改）：与收藏时间彻底脱钩，改为「覆盖顺延抽位」的随机排序。
 *   位置顺序、pin、一次性重洗标记存独立 key（cheLibraryLayout），不改 cheLibrary 条目结构，
 *   这样板块①（mj-pick）和日常收录模块写 cheLibrary 时零耦合、不会冲掉位置数据。
 *   详见备忘录 10.4。position order 的下标即窝心深浅（左浅右深），wm = index/(N-1)。
 */
(function () {
    'use strict';

    /* ───────────────── 存储（沿用 mj-pick 的键规则，只读 cheLibrary + 自己的 seen） ───────────────── */
    var K_LIBRARY = 'cheLibrary';
    var K_SEEN = 'libSeen';           // 点开看过的卡：{ "text||ts": 1 }
    var K_LAYOUT = 'cheLibraryLayout';// 随机排序的位置/pin/重洗标记，独立于 cheLibrary
    var SHUFFLE_FLAG = 'hlShuffled_v1'; // localStorage 一次性全重洗标记（只此一次）
    var PIN_CAP = 5;                  // pin 上限，防全钉死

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

    /* ───────────────── 状态 ───────────────── */
    var S = {
        items: [],        // {text, ts(fmt), rawTs, wm, src('che'|'daily'), pinned, from, key}
        seen: {},         // 已看过
        filter: 'all',
        sneakLeft: 2,
        begTimes: 0,
        busy: false,
        detailOpen: false,
        activeCard: null,
        dragging: false, startX: 0, startScroll: 0, moved: false,
        scale: 1,         // 窄屏缩放系数（舞台固定 680，整体 scale 适配）
        built: false,
        opened: false
    };

    /* 偷溜次数按天持久化：localStorage 存 {date, left}，跨天自动恢复 2 次，开门不再重置 */
    function todayKey() {
        var d = new Date();
        return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
    function sneakStoreKey() {
        var sid = (typeof SESSION_ID !== 'undefined' && SESSION_ID) ? SESSION_ID : 'default';
        return 'hlSneak_' + sid;
    }
    function loadSneak() {
        try {
            var raw = JSON.parse(localStorage.getItem(sneakStoreKey()) || 'null');
            if (raw && raw.date === todayKey()) return Math.max(0, Math.min(2, raw.left | 0));
        } catch (e) { }
        return 2;
    }
    function saveSneak(left) {
        try { localStorage.setItem(sneakStoreKey(), JSON.stringify({ date: todayKey(), left: left })); } catch (e) { }
    }
    S.sneakLeft = loadSneak();

    /* ───────────────── 数据准备 ───────────────── */
    function fmtTs(ts) {
        if (!ts) return '';
        var d = new Date(ts);
        if (isNaN(d.getTime())) return String(ts);
        function p(n) { return ('0' + n).slice(-2); }
        return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function isDaily(from) {
        var f = String(from || '').toLowerCase();
        return f === 'daily' || f === 'chat' || f.indexOf('日常') >= 0;
    }
    function itemKey(text, ts) { return String(text) + '||' + String(ts); }
    function srcName(s) { return s === 'che' ? '彻狸宇宙对话' : '日常聊天对话'; }

    /* ═════════ 随机排序核心（备忘录 10.4 定稿）═════════
       覆盖顺延抽位：N 张卡对 N 个位置。每张从 1~N 等概率抽目标位；
       后抽覆盖先抽——目标位上有非 pin 卡，则本卡占住该位、原占用者往后顺延找最近空位。
       pin 卡位置锁死、不进随机池；非 pin 卡抽目标时排除 pin 槽，顺延也越过 pin 槽。
       rnd(): 可注入随机源（0~1），便于测试；默认 Math.random。

       layoutOrder(prevOrder, allKeys, pinnedSet, rnd, reshuffleAll):
         - reshuffleAll=true：所有非 pin 卡重新抽位（一次性全重洗 / 3% 全洗）
         - false：老卡按 prevOrder 原位保留，只把新卡按覆盖顺延挤进来 */
    function layoutOrder(prevOrder, allKeys, pinnedSet, rnd, reshuffleAll) {
        rnd = rnd || Math.random;
        pinnedSet = pinnedSet || {};
        prevOrder = prevOrder || [];
        var N = allKeys.length;
        var slots = new Array(N).fill(null);
        var pinSlot = {}; // 下标 -> pin key

        // 1) pin 卡先锁定：尽量保留旧位置，否则从尾部往前找空位
        var pinKeys = allKeys.filter(function (k) { return !!pinnedSet[k]; });
        pinKeys.forEach(function (k) {
            var oldIdx = prevOrder.indexOf(k);
            var pos = (oldIdx >= 0 && oldIdx < N && slots[oldIdx] == null) ? oldIdx : -1;
            if (pos < 0) { for (var i = N - 1; i >= 0; i--) { if (slots[i] == null) { pos = i; break; } } }
            if (pos >= 0) { slots[pos] = k; pinSlot[pos] = 1; }
        });

        // 非 pin 槽（含已占 + 空槽）：抽目标位时从这里等概率抽，pin 位不进池
        function nonPinSlots() {
            var arr = [];
            for (var s = 0; s < N; s++) if (!pinSlot[s]) arr.push(s);
            return arr;
        }
        // 连锁落位：本卡占住 target，原占用者往后挪一格、再挤动下一位……直到遇到空槽。
        // 等价用户描述的「后抽覆盖先抽，a 顺延到 3，3 原有的再顺延到 4」——老卡相对顺序不变。
        // 跳过 pin 槽；环形兜底（空槽充足时不会绕满一圈）。
        function cascadePlace(target, card) {
            var cur = target, carry = card;
            for (var step = 0; step <= N; step++) {
                var occupant = slots[cur];
                slots[cur] = carry;
                if (occupant == null) return;           // 落到空槽，安放完成
                carry = occupant;                        // 被挤的卡带着往下走
                cur = (cur + 1) % N;
                while (pinSlot[cur]) cur = (cur + 1) % N; // 越过 pin 位
            }
        }
        function drawTarget() {
            var pool = nonPinSlots();
            return pool.length ? pool[Math.floor(rnd() * pool.length) % pool.length] : -1;
        }

        if (reshuffleAll) {
            // 全洗：所有非 pin 卡按输入顺序逐张抽位、连锁落位
            allKeys.filter(function (k) { return !pinnedSet[k]; }).forEach(function (k) {
                var t = drawTarget(); if (t >= 0) cascadePlace(t, k);
            });
        } else {
            // 新卡挤入：老的非 pin 卡按旧顺序落回原位，新卡逐张抽位、连锁挤入
            prevOrder.forEach(function (k, idx) {
                if (idx < N && slots[idx] == null && !pinnedSet[k]) slots[idx] = k;
            });
            allKeys.filter(function (k) { return !pinnedSet[k] && prevOrder.indexOf(k) < 0; })
                .forEach(function (k) {
                    var t = drawTarget(); if (t >= 0) cascadePlace(t, k);
                });
        }

        // 3) 兜底：未落位的卡塞进剩余非 pin 空位
        var empties = [];
        for (var e = 0; e < N; e++) if (slots[e] == null && !pinSlot[e]) empties.push(e);
        allKeys.forEach(function (k) {
            if (slots.indexOf(k) < 0 && empties.length) slots[empties.shift()] = k;
        });
        return slots; // 下标即位置 0..N-1
    }

    /* 每张被重新抽位的卡有 2% 概率被 pin；受 PIN_CAP 限制 */
    function maybePin(key, pinnedSet) {
        if (pinnedSet[key]) return false;
        var cnt = Object.keys(pinnedSet).length;
        if (cnt >= PIN_CAP) return false;
        if (Math.random() * 100 < 2) { pinnedSet[key] = 1; return true; }
        return false;
    }

    function loadLayout() {
        return dbLoad(K_LAYOUT, null).then(function (v) {
            if (v && typeof v === 'object' && Array.isArray(v.order)) return v;
            return { order: [], pinned: {}, version: 1 };
        });
    }
    function saveLayout(layout) { return dbSave(K_LAYOUT, layout); }

    function shuffleFlagKey() {
        var sid = (typeof SESSION_ID !== 'undefined' && SESSION_ID) ? SESSION_ID : 'default';
        return SHUFFLE_FLAG + '_' + sid;
    }
    function getShuffleFlag() { try { return localStorage.getItem(shuffleFlagKey()) === '1'; } catch (e) { return false; } }
    function setShuffleFlag() { try { localStorage.setItem(shuffleFlagKey(), '1'); } catch (e) { } }

    function loadData() {
        return Promise.all([dbLoad(K_LIBRARY, []), dbLoad(K_SEEN, {}), loadLayout()]).then(function (arr) {
            var raw = Array.isArray(arr[0]) ? arr[0] : [];
            S.seen = (arr[1] && typeof arr[1] === 'object') ? arr[1] : {};
            var layout = arr[2] || { order: [], pinned: {}, version: 1 };
            if (!layout.pinned || typeof layout.pinned !== 'object') layout.pinned = {};
            if (!Array.isArray(layout.order)) layout.order = [];

            var items = raw.map(function (e) {
                var text = String(e && e.text || '');
                var rawTs = (e && e.ts) || 0;
                return {
                    text: text,
                    rawTs: rawTs,
                    ts: fmtTs(rawTs),
                    from: String(e && e.from || ''),
                    src: isDaily(e && e.from) ? 'daily' : 'che',
                    pinned: !!layout.pinned[itemKey(text, rawTs)],
                    dialog: Array.isArray(e && e.dialog) ? e.dialog : null, // 日常对话卡：两人来回
                    key: itemKey(text, rawTs)
                };
            }).filter(function (it) { return !!it.text; });
            var byKey = {};
            items.forEach(function (it) { byKey[it.key] = it; });

            // 清洗 layout.order：去掉已不存在的 key
            var knownOrder = layout.order.filter(function (k) { return !!byKey[k]; });
            var allKeys = items.map(function (it) { return it.key; });
            var newKeys = allKeys.filter(function (k) { return knownOrder.indexOf(k) < 0; });

            var finalOrder = knownOrder.slice(), layoutChanged = false;

            // A) 一次性全重洗（只此一次）：本次更新首次打开时，对所有卡全量洗一遍
            if (!getShuffleFlag()) {
                finalOrder = layoutOrder([], allKeys, layout.pinned, Math.random, true);
                // 全洗时每张卡落位瞬间 2% pin
                allKeys.forEach(function (k) { if (maybePin(k, layout.pinned)) layoutChanged = true; });
                setShuffleFlag();
                layoutChanged = true;
            } else if (newKeys.length) {
                // B) 有新卡：3% 概率全量重洗，否则新卡按覆盖顺延挤进来
                var reshuffleAll = Math.random() * 100 < 3;
                finalOrder = layoutOrder(knownOrder, allKeys, layout.pinned, Math.random, reshuffleAll);
                // 新卡落位瞬间 2% pin（全洗时上面已对所有卡判过，这里只对新卡）
                if (!reshuffleAll) newKeys.forEach(function (k) { if (maybePin(k, layout.pinned)) layoutChanged = true; });
                layoutChanged = true;
            } else {
                // C) 无新卡：补上尚未落位的 key（老数据兼容），顺序照旧
                if (knownOrder.length !== allKeys.length) {
                    finalOrder = layoutOrder(knownOrder, allKeys, layout.pinned, Math.random, false);
                    layoutChanged = true;
                }
            }

            // 按最终 order 排 items，wm 由位置下标决定（左浅右深），与收藏时间彻底脱钩
            S.items = [];
            finalOrder.forEach(function (k, i) {
                var it = byKey[k]; if (!it) return;
                it.wm = allKeys.length <= 1 ? 1 : i / (allKeys.length - 1);
                it.pinned = !!layout.pinned[k];
                S.items.push(it);
            });
            layout.order = finalOrder;
            if (layoutChanged) saveLayout(layout);
        });
    }

    /* ───────────────── 颜色 / 文本工具 ───────────────── */
    function mix(a, b, w) {
        function p(h) { return [parseInt(h.substr(0, 2), 16), parseInt(h.substr(2, 2), 16), parseInt(h.substr(4, 2), 16)]; }
        var A = p(a), B = p(b);
        return A.map(function (v, k) { return Math.round(v + (B[k] - v) * w); })
            .map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('');
    }
    function frontText(s) {
        if (s.length <= 10) return s;
        var m = s.match(/^[^，。！？!?；;]+/);
        var head = m ? m[0] : s.slice(0, 9);
        if (head.length > 10) head = head.slice(0, 10);
        return head + (head.length < s.length ? '…' : '');
    }
    function esc(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    /* 昵称动态跟随（settings.myName / settings.partnerName），改名后卡面自动变 */
    function nameOf(who) {
        var st = (typeof settings !== 'undefined') ? settings : (window.settings || {});
        return who === 'user' ? (st.myName || '我') : (st.partnerName || '对方');
    }
    /* 对话卡：dialog=[{who:'user'|'him', text}] → 带说话人的行；普通卡返回 null */
    function dialogLines(it) {
        if (!it.dialog || !it.dialog.length) return null;
        return it.dialog.map(function (turn) {
            return nameOf(turn.who) + '：' + String(turn.text == null ? '' : turn.text);
        });
    }
    /* 卡面可见文字：普通卡=截断首句；对话卡=前两条简短来回（每条截断） */
    function cardFront(it) {
        var lines = dialogLines(it);
        if (!lines) return frontText(it.text);
        var short = lines.slice(0, 2).map(function (ln) {
            return ln.length > 14 ? ln.slice(0, 14) + '…' : ln;
        });
        return short.join('\n');
    }
    /* 详情全文：对话卡=完整来回（换行）；普通卡=原文 */
    function fullText(it) {
        var lines = dialogLines(it);
        return lines ? lines.join('\n') : it.text;
    }
    function toast(msg) {
        var t = q('#hl-toast'); if (!t) return;
        t.textContent = msg; t.classList.add('on');
        clearTimeout(t._t); t._t = setTimeout(function () { t.classList.remove('on'); }, 1800);
    }

    /* ───────────────── DOM 构建 ───────────────── */
    var STYLE_ID = 'his-library-style';
    var MODAL_ID = 'his-library-modal';

    function css() {
        return [
            /* 颜色隔离：全局 .modal 带 blur(8px)+黑底，会让馆内配色发艳发脏。
               这里对图书馆自己的 modal 关掉 backdrop-filter、改成中性遮罩，色值保持定稿不动。 */
            '#' + MODAL_ID + '{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;background:linear-gradient(165deg,#eae0de 0%,#ddd0cd 100%)!important}',
            '#' + MODAL_ID + ' .hl-modal-content{font-family:Georgia,"Noto Serif SC",serif!important;-webkit-font-smoothing:antialiased!important;text-rendering:optimizeLegibility!important}',
            '#' + MODAL_ID + ' .hl-modal-content{max-width:96vw;width:760px;padding:12px 14px 10px;}',
            '#' + MODAL_ID + ' .hl-wrap{position:relative;width:100%;height:470px;overflow:hidden;border-radius:14px;}',
            '#' + MODAL_ID + ' .hl-stage{position:absolute;top:0;left:50%;width:680px;height:470px;margin-left:-340px;',
            '  transform-origin:top center;border-radius:16px;overflow:hidden;background:#f8f3f0;box-shadow:0 4px 14px rgba(94,64,56,.12)}',
            '#' + MODAL_ID + ' *{box-sizing:border-box}',
            '#' + MODAL_ID + ' .hl-stage{font-family:Georgia,"Noto Serif SC",serif;color:#5e4038}',
            /* 门 */
            '#' + MODAL_ID + ' .hl-doorScene{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:5;transition:opacity .5s ease;',
            '  background:radial-gradient(ellipse at 50% 38%,#716d66 0%,#4b4945 56%,#2c2b29 100%)}',
            '#' + MODAL_ID + ' .hl-doorScene:before{content:"";position:absolute;inset:0;pointer-events:none;',
            '  background:repeating-linear-gradient(to bottom,transparent 0,transparent 63px,rgba(0,0,0,.14) 64px,transparent 65px),repeating-linear-gradient(to right,transparent 0,transparent 127px,rgba(0,0,0,.09) 128px,transparent 129px)}',
            '#' + MODAL_ID + ' .hl-doorScene.gone{opacity:0;pointer-events:none}',
            '#' + MODAL_ID + ' .hl-doorSvg{width:232px;height:294px;filter:drop-shadow(0 16px 24px rgba(0,0,0,.55));position:relative;z-index:1}',
            '#' + MODAL_ID + ' .hl-leafL,.hl-leafR{transition:transform .9s cubic-bezier(.2,.8,.2,1)}',
            '#' + MODAL_ID + ' .hl-leafL{transform-origin:left center}',
            '#' + MODAL_ID + ' .hl-leafR{transform-origin:right center}',
            '#' + MODAL_ID + ' .hl-doorSvg.open .hl-leafL{transform:perspective(650px) rotateY(-74deg)}',
            '#' + MODAL_ID + ' .hl-doorSvg.open .hl-leafR{transform:perspective(650px) rotateY(74deg)}',
            '#' + MODAL_ID + ' .hl-knockLine{font-size:13.5px;color:#ded7c9;margin:14px 0 4px;min-height:20px;text-align:center;max-width:560px;line-height:1.7;position:relative;z-index:1;text-shadow:0 1px 3px rgba(0,0,0,.5)}',
            '#' + MODAL_ID + ' .hl-doorBtns{display:flex;gap:12px;margin-top:8px;position:relative;z-index:1;flex-wrap:wrap;justify-content:center}',
            '#' + MODAL_ID + ' .hl-btn{border:1px solid #9aa19b;background:linear-gradient(to bottom,#5e635f,#393e3c);color:#ece6d8;border-radius:3px;',
            '  padding:9px 20px;font:400 12.5px Georgia,"Noto Serif SC",serif;cursor:pointer;letter-spacing:1.2px;',
            '  transition:transform .18s ease,box-shadow .18s ease,background .18s ease;box-shadow:inset 0 1px rgba(255,255,255,.14),0 4px 12px rgba(0,0,0,.4)}',
            '#' + MODAL_ID + ' .hl-btn:hover{transform:translateY(-2px);background:linear-gradient(to bottom,#70766f,#464c49);box-shadow:inset 0 1px rgba(255,255,255,.2),0 8px 18px rgba(0,0,0,.5)}',
            '#' + MODAL_ID + ' .hl-btn.ghost{border-color:rgba(200,208,201,.45);background:rgba(255,255,255,.05);color:#c6cec6;box-shadow:none}',
            '#' + MODAL_ID + ' .hl-btn.ghost:hover{background:rgba(255,255,255,.11)}',
            '#' + MODAL_ID + ' .hl-btn:disabled{opacity:.4;cursor:default;transform:none}',
            /* 求求他 */
            '#' + MODAL_ID + ' .hl-beg{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%) scale(.94);width:min(440px,94%);',
            '  background:rgba(52,55,53,.97);border:1px solid #919a93;border-radius:5px;padding:20px 22px;z-index:9;',
            '  box-shadow:0 18px 44px rgba(0,0,0,.55);opacity:0;pointer-events:none;transition:opacity .35s ease,transform .35s ease}',
            '#' + MODAL_ID + ' .hl-beg.on{opacity:1;pointer-events:auto;transform:translate(-50%,-50%) scale(1)}',
            '#' + MODAL_ID + ' .hl-begHis{font-size:13.5px;color:#ddd6c8;line-height:1.7;margin-bottom:12px;text-align:center}',
            '#' + MODAL_ID + ' .hl-begTip{font-size:11.5px;color:#aab2ab;text-align:center;margin:8px 0 0;min-height:16px}',
            '#' + MODAL_ID + ' .hl-beg textarea{width:100%;height:82px;resize:none;border:1px solid #6f7772;border-radius:4px;padding:10px 12px;',
            '  font:13px Georgia,"Noto Serif SC",serif;color:#eee8dc;background:rgba(20,22,21,.7);outline:none}',
            '#' + MODAL_ID + ' .hl-beg textarea:focus{border-color:#c8d0c8}',
            '#' + MODAL_ID + ' .hl-begRow{display:flex;justify-content:center;gap:10px;margin-top:12px;align-items:center;flex-wrap:wrap}',
            '#' + MODAL_ID + ' .hl-begCount{font-size:11px;color:#aab2ab}',
            '#' + MODAL_ID + ' .hl-dice{position:absolute;left:50%;top:36%;transform:translate(-50%,-50%);font-size:22px;color:#ded7c9;pointer-events:none;opacity:0;transition:opacity .2s ease;z-index:3}',
            '#' + MODAL_ID + ' .hl-dice.show{opacity:1;animation:hlRoll .5s ease}',
            '@keyframes hlRoll{0%{transform:translate(-50%,-50%) rotate(0)}100%{transform:translate(-50%,-50%) rotate(360deg)}}',
            /* 图书馆 */
            '#' + MODAL_ID + ' .hl-library{position:absolute;inset:0;opacity:0;pointer-events:none;transition:opacity .5s ease;z-index:2}',
            '#' + MODAL_ID + ' .hl-library.on{opacity:1;pointer-events:auto}',
            '#' + MODAL_ID + ' .hl-bg{position:absolute;inset:0;width:680px;height:470px;pointer-events:none}',
            '#' + MODAL_ID + ' .hl-filters{position:absolute;left:0;right:0;top:12px;display:flex;gap:8px;justify-content:center;z-index:6;flex-wrap:wrap}',
            '#' + MODAL_ID + ' .hl-pill{border:1px solid #cbb0c1;background:rgba(253,249,252,.82);color:#8a6a80;border-radius:18px;padding:5px 14px;',
            '  font:500 11px Georgia,"Noto Serif SC",serif;cursor:pointer;transition:all .2s ease}',
            '#' + MODAL_ID + ' .hl-pill.on{background:linear-gradient(to bottom,#B37AA6,#9c6a8a);color:#fff;border-color:#9c6a8a;box-shadow:0 3px 8px rgba(125,74,104,.22)}',
            '#' + MODAL_ID + ' .hl-viewport{position:absolute;inset:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y;cursor:grab}',
            '#' + MODAL_ID + ' .hl-viewport:active{cursor:grabbing}',
            '#' + MODAL_ID + ' .hl-viewport::-webkit-scrollbar{display:none}',
            '#' + MODAL_ID + ' .hl-track{position:relative;height:470px}',
            '#' + MODAL_ID + ' .hl-card{position:absolute;transform:scale(1);transform-origin:50% 70%;transition:transform .32s ease,filter .32s ease;cursor:pointer;user-select:none;z-index:1}',
            '#' + MODAL_ID + ' .hl-card:hover{transform:scale(1.08);z-index:20;filter:drop-shadow(0 10px 14px rgba(143,89,71,.18))}',
            '#' + MODAL_ID + ' .hl-card-tilt{position:absolute;inset:0;transform-style:preserve-3d;transform:perspective(700px) rotateY(var(--ang));transition:transform .38s ease}',
            '#' + MODAL_ID + ' .hl-card:hover .hl-card-tilt{transform:perspective(700px) rotateY(0deg)}',
            '#' + MODAL_ID + ' .hl-card-flip{position:absolute;inset:0;transform-style:preserve-3d;transition:transform .68s cubic-bezier(.2,.7,.2,1)}',
            '#' + MODAL_ID + ' .hl-card.is-flipped .hl-card-flip{transform:rotateY(180deg)}',
            '#' + MODAL_ID + ' .hl-face{position:absolute;inset:0;backface-visibility:hidden;-webkit-backface-visibility:hidden;border-radius:10px;',
            '  border:1.5px solid var(--bc);background:linear-gradient(to bottom,var(--bt),var(--bb));box-shadow:0 6px 16px rgba(143,89,71,.30);',
            '  display:flex;align-items:center;justify-content:center;text-align:center;padding:8px;color:var(--tc);font-weight:500;line-height:1.55;overflow:hidden}',
            '#' + MODAL_ID + ' .hl-front{font-size:var(--fs);white-space:pre-line;line-height:1.42}',
            '#' + MODAL_ID + ' .hl-back{transform:rotateY(180deg);font-size:var(--fsBack);background:linear-gradient(to bottom,var(--bt2),var(--bb2));color:var(--tc)}',
            '#' + MODAL_ID + ' .hl-back .hl-full{display:-webkit-box;-webkit-line-clamp:8;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-line}',
            '#' + MODAL_ID + ' .hl-pinMark{position:absolute;top:5px;left:6px;font-size:11px;line-height:1;z-index:3;filter:drop-shadow(0 1px 2px rgba(125,74,104,.3))}',
            '#' + MODAL_ID + ' .hl-newMark{position:absolute;top:5px;right:6px;font-size:8px;letter-spacing:.3px;color:#fff;background:#B5486A;border-radius:7px;padding:2px 5px;line-height:1;z-index:3;font-family:Georgia,serif}',
            '#' + MODAL_ID + ' .hl-heart{position:absolute;right:16px;top:378px;width:38px;height:38px;pointer-events:none;transform-origin:50% 62%;transition:opacity .45s ease,transform .45s ease,filter .45s ease}',
            '#' + MODAL_ID + ' .hl-heart .hl{transition:opacity .45s ease}',
            '#' + MODAL_ID + ' .hl-heart.tip{opacity:.46;transform:scale(.82);filter:blur(.6px) drop-shadow(0 3px 4px rgba(143,89,71,.16))}',
            '#' + MODAL_ID + ' .hl-heart.tip .hl{opacity:.12}',
            '#' + MODAL_ID + ' .hl-heart.arrived{opacity:1;transform:scale(1.14);filter:drop-shadow(0 6px 9px rgba(125,74,104,.5))}',
            '#' + MODAL_ID + ' .hl-heart.arrived .hl{opacity:.55}',
            /* 详情 */
            '#' + MODAL_ID + ' .hl-dmask{position:absolute;inset:0;z-index:40;background:rgba(248,243,240,.7);opacity:0;pointer-events:none;transition:opacity .4s ease}',
            '#' + MODAL_ID + ' .hl-dmask.on{opacity:1;pointer-events:auto}',
            '#' + MODAL_ID + ' .hl-detail{position:absolute;left:253px;top:20px;width:174px;height:420px;z-index:41;opacity:0;pointer-events:none;',
            '  transform-style:preserve-3d;transition:transform .62s cubic-bezier(.2,.8,.2,1),opacity .35s ease}',
            '#' + MODAL_ID + ' .hl-detail.on{opacity:1;pointer-events:auto;cursor:pointer}',
            '#' + MODAL_ID + ' .hl-dtilt{position:absolute;inset:0;transform-style:preserve-3d;transform:perspective(700px) rotateY(var(--dang,0deg));transition:transform .5s ease}',
            '#' + MODAL_ID + ' .hl-detail.on .hl-dtilt{transform:perspective(700px) rotateY(0deg)}',
            '#' + MODAL_ID + ' .hl-detail.closing .hl-dtilt{transform:perspective(700px) rotateY(var(--dang,0deg))}',
            '#' + MODAL_ID + ' .hl-dflip{position:absolute;inset:0;transform-style:preserve-3d;transition:transform .62s cubic-bezier(.2,.8,.2,1)}',
            '#' + MODAL_ID + ' .hl-detail.flip .hl-dflip{transform:rotateY(180deg)}',
            '#' + MODAL_ID + ' .hl-df,.hl-db{position:absolute;inset:0;backface-visibility:hidden;-webkit-backface-visibility:hidden;border-radius:12px;',
            '  border:1.5px solid #B37AA6;box-shadow:0 18px 44px rgba(143,89,71,.28);display:flex;align-items:center;justify-content:center;',
            '  text-align:center;padding:18px;color:#6e3f5e;transition:border-radius .5s ease,box-shadow .5s ease,border-color .5s ease}',
            '#' + MODAL_ID + ' .hl-df{background:linear-gradient(to bottom,#FBF7FA,#D6B4CB);font-size:16px;line-height:1.65}',
            '#' + MODAL_ID + ' .hl-db{background:linear-gradient(to bottom,#FBF7FA,#E7D3E1);transform:rotateY(180deg);align-items:stretch;justify-content:stretch;padding:14px}',
            '#' + MODAL_ID + ' .hl-detail.closing .hl-df,.hl-detail.closing .hl-db{border-radius:10px;box-shadow:0 6px 16px rgba(143,89,71,.30);border-color:var(--dbc,#B37AA6)}',
            '#' + MODAL_ID + ' .hl-scroll{width:100%;height:100%;overflow-y:auto;overscroll-behavior:contain;text-align:left;font-size:14px;line-height:1.95;white-space:pre-line;',
            '  padding:2px 6px 26px;scrollbar-width:thin;scrollbar-color:rgba(143,89,71,.35) transparent}',
            '#' + MODAL_ID + ' .hl-scroll::-webkit-scrollbar{width:4px}',
            '#' + MODAL_ID + ' .hl-scroll::-webkit-scrollbar-thumb{background:rgba(143,89,71,.35);border-radius:4px}',
            '#' + MODAL_ID + ' .hl-dmore{position:absolute;right:14px;bottom:9px;font-size:10px;color:rgba(110,63,94,.55);pointer-events:none}',
            '#' + MODAL_ID + ' .hl-meta{position:absolute;left:10px;bottom:8px;text-align:left;font:9px Georgia,"Noto Serif SC",serif;',
            '  color:rgba(110,63,94,.42);line-height:1.5;pointer-events:none;letter-spacing:.2px}',
            '#' + MODAL_ID + ' .hl-meta b{color:rgba(110,63,94,.6);font-weight:600}',
            '#' + MODAL_ID + ' .hl-empty{position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);text-align:center;font:13px Georgia,"Noto Serif SC",serif;color:rgba(110,63,94,.62);line-height:1.9;z-index:3}',
            '#' + MODAL_ID + ' .hl-toast{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);background:rgba(110,63,94,.92);color:#fff;',
            '  font:12px Georgia,"Noto Serif SC",serif;padding:9px 18px;border-radius:20px;opacity:0;pointer-events:none;transition:opacity .3s ease;z-index:60}',
            '#' + MODAL_ID + ' .hl-toast.on{opacity:1}',
            '@media(max-width:560px){#' + MODAL_ID + ' .hl-modal-content{padding:8px 6px 6px;}}'
        ].join('');
    }

    var DOOR_SVG =
        '<svg class="hl-doorSvg" id="hl-doorSvg" viewBox="0 0 260 330" aria-hidden="true">' +
        '<defs>' +
        '<linearGradient id="hlStoneG" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#9c958b"/><stop offset="30%" stop-color="#d2c9bb"/><stop offset="60%" stop-color="#b8ad9f"/><stop offset="100%" stop-color="#8d857b"/></linearGradient>' +
        '<linearGradient id="hlStoneTop" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#ded4c6"/><stop offset="100%" stop-color="#a89e91"/></linearGradient>' +
        '<linearGradient id="hlMetalG" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#5c6463"/><stop offset="22%" stop-color="#9aa2a0"/><stop offset="48%" stop-color="#79827f"/><stop offset="76%" stop-color="#aab2ae"/><stop offset="100%" stop-color="#515a58"/></linearGradient>' +
        '<linearGradient id="hlPanelG" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#aab2ad"/><stop offset="50%" stop-color="#858e8a"/><stop offset="100%" stop-color="#646d69"/></linearGradient>' +
        '<radialGradient id="hlBrassG" cx="35%" cy="30%" r="70%"><stop offset="0%" stop-color="#e7d3a2"/><stop offset="55%" stop-color="#b39357"/><stop offset="100%" stop-color="#6d552e"/></radialGradient>' +
        '<linearGradient id="hlHoleG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1b1e1c"/><stop offset="100%" stop-color="#0d0f0e"/></linearGradient>' +
        '</defs>' +
        '<rect x="34" y="44" width="192" height="278" fill="url(#hlHoleG)"/>' +
        '<rect x="6" y="38" width="28" height="288" fill="url(#hlStoneG)" stroke="#7d756a" stroke-width="1"/>' +
        '<rect x="226" y="38" width="28" height="288" fill="url(#hlStoneG)" stroke="#7d756a" stroke-width="1"/>' +
        '<g stroke="#8d8377" stroke-width="1" opacity=".55" fill="none">' +
        '<path d="M12 44 V320 M18 44 V320 M24 44 V320 M30 44 V320"/>' +
        '<path d="M232 44 V320 M238 44 V320 M244 44 V320 M250 44 V320"/></g>' +
        '<rect x="2" y="30" width="36" height="12" fill="url(#hlStoneTop)" stroke="#7d756a" stroke-width="1"/>' +
        '<rect x="222" y="30" width="36" height="12" fill="url(#hlStoneTop)" stroke="#7d756a" stroke-width="1"/>' +
        '<rect x="2" y="320" width="36" height="12" fill="url(#hlStoneTop)" stroke="#7d756a" stroke-width="1"/>' +
        '<rect x="222" y="320" width="36" height="12" fill="url(#hlStoneTop)" stroke="#7d756a" stroke-width="1"/>' +
        '<path d="M2 32 Q130 -18 258 32 L258 16 Q130 -34 2 16 Z" fill="url(#hlStoneTop)" stroke="#7d756a" stroke-width="1"/>' +
        '<path d="M10 30 Q130 -10 250 30" fill="none" stroke="#efe6d8" stroke-width="2" opacity=".5"/>' +
        '<path d="M118 5 l12 -11 12 11 -3 23 -18 0 Z" fill="url(#hlStoneTop)" stroke="#7d756a" stroke-width="1"/>' +
        '<path d="M130 -1 l4 6 -4 6 -4 -6 Z" fill="url(#hlBrassG)" opacity=".85"/>' +
        '<g class="hl-leafL"><rect x="36" y="46" width="94" height="274" fill="url(#hlMetalG)" stroke="#3d4644" stroke-width="2"/>' +
        '<rect x="41" y="51" width="84" height="264" fill="none" stroke="#c3cbc6" stroke-width=".8" opacity=".5"/>' +
        '<g class="hl-reliefs" data-leaf="L"></g>' +
        '<circle cx="119" cy="184" r="10" fill="none" stroke="url(#hlBrassG)" stroke-width="4.5"/>' +
        '<circle cx="119" cy="168" r="5.5" fill="url(#hlBrassG)"/><rect x="115" y="192" width="8" height="20" rx="3" fill="url(#hlBrassG)"/></g>' +
        '<g class="hl-leafR"><rect x="130" y="46" width="94" height="274" fill="url(#hlMetalG)" stroke="#3d4644" stroke-width="2"/>' +
        '<rect x="135" y="51" width="84" height="264" fill="none" stroke="#c3cbc6" stroke-width=".8" opacity=".5"/>' +
        '<g class="hl-reliefs" data-leaf="R"></g>' +
        '<circle cx="141" cy="184" r="10" fill="none" stroke="url(#hlBrassG)" stroke-width="4.5"/>' +
        '<circle cx="141" cy="168" r="5.5" fill="url(#hlBrassG)"/><rect x="137" y="192" width="8" height="20" rx="3" fill="url(#hlBrassG)"/></g>' +
        '</svg>';

    var BG_SVG =
        '<svg class="hl-bg" width="680" height="470" viewBox="0 0 680 470" aria-hidden="true">' +
        '<defs>' +
        '<linearGradient id="hlBase" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#f8f3f0"/><stop offset="55%" stop-color="#f5eee9"/><stop offset="100%" stop-color="#f2e8e9"/></linearGradient>' +
        '<radialGradient id="hlBackLight" cx="50%" cy="34%" r="70%"><stop offset="0%" stop-color="#ecded4"/><stop offset="42%" stop-color="#dfc8bd"/><stop offset="78%" stop-color="#d0b4a7"/><stop offset="100%" stop-color="#c4a69c"/></radialGradient>' +
        '<radialGradient id="hlLeftShade"><stop offset="0%" stop-color="#ac8e83" stop-opacity=".58"/><stop offset="52%" stop-color="#ac8e83" stop-opacity=".28"/><stop offset="100%" stop-color="#ac8e83" stop-opacity="0"/></radialGradient>' +
        '<radialGradient id="hlRightShade"><stop offset="0%" stop-color="#ac8e83" stop-opacity=".58"/><stop offset="52%" stop-color="#ac8e83" stop-opacity=".28"/><stop offset="100%" stop-color="#ac8e83" stop-opacity="0"/></radialGradient>' +
        '<radialGradient id="hlFloorField"><stop offset="0%" stop-color="#dcc6d0" stop-opacity=".96"/><stop offset="46%" stop-color="#e9d8de" stop-opacity=".76"/><stop offset="78%" stop-color="#f2e8e9" stop-opacity=".28"/><stop offset="100%" stop-color="#f2e8e9" stop-opacity="0"/></radialGradient>' +
        '<radialGradient id="hlFloorReflect"><stop offset="0%" stop-color="#fff7fb" stop-opacity=".55"/><stop offset="60%" stop-color="#fff7fb" stop-opacity=".18"/><stop offset="100%" stop-color="#fff7fb" stop-opacity="0"/></radialGradient>' +
        '<radialGradient id="hlContactShade"><stop offset="0%" stop-color="#8f5947" stop-opacity=".16"/><stop offset="55%" stop-color="#8f5947" stop-opacity=".07"/><stop offset="100%" stop-color="#8f5947" stop-opacity="0"/></radialGradient>' +
        '<filter id="hlSoft" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="14"/></filter>' +
        '<filter id="hlSoft2" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="7"/></filter>' +
        '<radialGradient id="hlHg" cx="35%" cy="30%" r="75%"><stop offset="0%" stop-color="#d9a8c8"/><stop offset="55%" stop-color="#B37AA6"/><stop offset="100%" stop-color="#7d4a68"/></radialGradient>' +
        '</defs>' +
        '<rect width="680" height="470" fill="url(#hlBase)"/>' +
        '<rect width="680" height="470" fill="url(#hlBackLight)"/>' +
        '<ellipse cx="-55" cy="195" rx="335" ry="350" fill="url(#hlLeftShade)" filter="url(#hlSoft)"/>' +
        '<ellipse cx="735" cy="195" rx="335" ry="350" fill="url(#hlRightShade)" filter="url(#hlSoft)"/>' +
        '<ellipse cx="340" cy="448" rx="640" ry="300" fill="url(#hlFloorField)"/>' +
        '<ellipse cx="340" cy="355" rx="310" ry="90" fill="url(#hlFloorReflect)" filter="url(#hlSoft)"/>' +
        '<ellipse cx="340" cy="278" rx="385" ry="24" fill="url(#hlContactShade)" filter="url(#hlSoft2)"/>' +
        '</svg>';

    function heartSVG() {
        return '<svg class="hl-heart tip" id="hl-heart" viewBox="0 0 100 100">' +
            '<path d="M50 86 C50 86 8 58 8 33 C8 18 20 8 34 8 C43 8 49 13 50 19 C51 13 57 8 66 8 C80 8 92 18 92 33 C92 58 50 86 50 86 Z" fill="url(#hlHg)"/>' +
            '<ellipse class="hl" cx="34" cy="26" rx="12" ry="8" fill="rgba(255,255,255,.5)" transform="rotate(-20 34 26)"/></svg>';
    }

    function modalHTML() {
        return '<div class="hl-modal-content">' +
            '<div class="modal-title"><i class="fas fa-scroll"></i><span>他的图书馆</span></div>' +
            '<div class="hl-wrap" id="hl-wrap"><div class="hl-stage" id="hl-stage">' +
            // 门
            '<div class="hl-doorScene" id="hl-doorScene">' + DOOR_SVG +
            '<div class="hl-knockLine" id="hl-knockLine">这是他的私人空间。想进去，得先敲门。</div>' +
            '<div class="hl-doorBtns">' +
            '<button class="hl-btn" id="hl-knockBtn">敲门</button>' +
            '<button class="hl-btn ghost" id="hl-sneakBtn">溜进去</button>' +
            '</div></div>' +
            // 求求他
            '<div class="hl-beg" id="hl-beg">' +
            '<div class="hl-begHis" id="hl-begHis"></div>' +
            '<textarea id="hl-begText" placeholder="真的写点什么求求他吧……"></textarea>' +
            '<div class="hl-begRow"><span class="hl-begCount" id="hl-begCount"></span>' +
            '<button class="hl-btn" id="hl-begSubmit">求他让我进去</button>' +
            '<button class="hl-btn ghost" id="hl-begGiveUp">算了</button></div>' +
            '<div class="hl-begTip" id="hl-begTip"></div></div>' +
            '<div class="hl-dice" id="hl-dice">🎲</div>' +
            // 图书馆
            '<div class="hl-library" id="hl-library">' + BG_SVG +
            '<div class="hl-filters" id="hl-filters">' +
            '<div class="hl-pill on" data-src="all">全部</div>' +
            '<div class="hl-pill" data-src="che">彻狸宇宙</div>' +
            '<div class="hl-pill" data-src="daily">日常聊天</div>' +
            '</div>' +
            '<div class="hl-viewport" id="hl-viewport"><div class="hl-track" id="hl-track"></div></div>' +
            '<div class="hl-empty" id="hl-empty" style="display:none">他还没收下你说的话。<br>去和他聊聊天，或者走一遍挑字卡。</div>' +
            heartSVG() +
            '<div class="hl-dmask" id="hl-dmask"></div>' +
            '<div class="hl-detail" id="hl-detail"><div class="hl-dtilt"><div class="hl-dflip">' +
            '<div class="hl-df" id="hl-df"></div>' +
            '<div class="hl-db"><div class="hl-scroll" id="hl-dscroll"></div>' +
            '<div class="hl-dmore" id="hl-dmore"></div><div class="hl-meta" id="hl-meta"></div></div>' +
            '</div></div></div>' +
            '</div>' +
            '<div class="hl-toast" id="hl-toast"></div>' +
            '</div></div>' +
            '<div class="modal-buttons"><button class="modal-btn modal-btn-secondary" id="hl-leaveBtn">离开</button></div>' +
            '</div>';
    }

    function buildModal() {
        if (S.built) return;
        if (!document.getElementById(STYLE_ID)) {
            var st = document.createElement('style');
            st.id = STYLE_ID; st.textContent = css();
            document.head.appendChild(st);
        }
        if (document.getElementById(MODAL_ID)) { S.built = true; return; }
        var m = document.createElement('div');
        m.className = 'modal'; m.id = MODAL_ID;
        m.style.display = 'none';
        m.innerHTML = modalHTML();
        document.body.appendChild(m);
        S.built = true;
        buildReliefs();
        bindAll();
        fitStage();
        window.addEventListener('resize', function () {
            if (!S.opened) return;
            fitStage(); centerIt(); updateHeart();
        });
    }

    /* 铜门浮雕格（古典细密纹样，低对比） */
    function buildReliefs() {
        var SC = '#cfd7d1';
        var motifs = [
            function () {
                return '<g fill="none" stroke="' + SC + '" stroke-width=".85" opacity=".44">' +
                    '<path d="M20 36 C20 26 11 25 9 18 C7 11 14 7 18 11 C22 15 18 20 14 17"/>' +
                    '<path d="M20 36 C20 26 29 25 31 18 C33 11 26 7 22 11 C18 15 22 20 26 17"/>' +
                    '<path d="M20 36 V12 M20 18 q-5 -5 -9 -3 M20 18 q5 -5 9 -3 M20 27 q-4 -4 -7 -2 M20 27 q4 -4 7 -2"/>' +
                    '<circle cx="20" cy="9" r="1.5" fill="' + SC + '" stroke="none" opacity=".5"/></g>';
            },
            function () {
                var p = '<g fill="none" stroke="' + SC + '" stroke-width=".85" opacity=".42">' +
                    '<circle cx="20" cy="20" r="12"/><circle cx="20" cy="20" r="6.5"/>' +
                    '<circle cx="20" cy="20" r="2.4" fill="' + SC + '" stroke="none" opacity=".45"/>';
                for (var a = 0; a < 4; a++) {
                    p += '<g transform="rotate(' + (a * 45) + ' 20 20)"><path d="M20 8 Q24.5 14 20 20 Q15.5 14 20 8"/>' +
                        '<path d="M20 13 Q23 16.5 20 20 Q17 16.5 20 13"/></g>';
                }
                return p + '</g>';
            },
            function () {
                var p = '<g fill="none" stroke="' + SC + '" stroke-width=".8" opacity=".4">';
                for (var y = 8; y <= 32; y += 8) {
                    p += '<path d="M5 ' + y + ' q7.5 8 15 0 q7.5 -8 15 0"/><path d="M5 ' + (y + 4) + ' q7.5 -8 15 0 q7.5 8 15 0"/>';
                }
                return p + '</g>';
            },
            function () {
                return '<g fill="none" stroke="' + SC + '" stroke-width=".85" opacity=".44">' +
                    '<path d="M20 36 V20 M20 20 C12 19 8 13 8 8 C13 9 17 13 20 18 C23 13 27 9 32 8 C32 13 28 19 20 20"/>' +
                    '<path d="M20 20 L11 11 M20 20 L14.5 9 M20 20 L20 7 M20 20 L25.5 9 M20 20 L29 11"/>' +
                    '<path d="M15 30 q5 3 10 0"/></g>';
            },
            function () {
                var p = '<g fill="none" stroke="' + SC + '" stroke-width=".85" opacity=".42">' +
                    '<path d="M7 36 C14 28 10 18 18 14 C24 10 30 14 31 7"/>' +
                    '<path d="M14 27 q-5 -3 -4 -8 M23 18 q5 -2 7 -6"/>';
                var g = [[17, 21], [22, 20], [20, 25], [25, 24], [19, 29], [24, 29], [21, 33]];
                for (var i = 0; i < g.length; i++) {
                    p += '<circle cx="' + g[i][0] + '" cy="' + g[i][1] + '" r="2.3" fill="' + SC + '" stroke="none" opacity=".42"/>';
                }
                return p + '</g>';
            },
            function () {
                return '<g fill="none" stroke="' + SC + '" stroke-width=".85" opacity=".44">' +
                    '<path d="M20 36 V20 M20 20 C14 16 12 10 14 7 C17 8 19 13 20 16 C21 13 23 8 26 7 C28 10 26 16 20 20"/>' +
                    '<path d="M13 22 q7 4 14 0 M15 30 q5 3 10 0"/>' +
                    '<circle cx="20" cy="11" r="1.4" fill="' + SC + '" stroke="none" opacity=".5"/></g>';
            }
        ];
        var m = document.getElementById(MODAL_ID);
        m.querySelectorAll('.hl-reliefs').forEach(function (g) {
            var x0 = g.getAttribute('data-leaf') === 'L' ? 41 : 135, html = '', k = 0;
            for (var r = 0; r < 6; r++) {
                for (var c = 0; c < 2; c++) {
                    var x = x0 + c * 44, y = 53 + r * 43.5;
                    html += '<g transform="translate(' + x + ',' + y.toFixed(1) + ')">' +
                        '<rect x="0" y="0" width="40" height="41" rx="2" fill="url(#hlPanelG)" stroke="#404947" stroke-width="1.2"/>' +
                        '<rect x="2.2" y="2.2" width="35.6" height="36.6" rx="1.5" fill="none" stroke="#c7cfc9" stroke-width=".8" opacity=".55"/>' +
                        '<rect x="3.6" y="3.6" width="32.8" height="33.8" rx="1" fill="none" stroke="#3f4845" stroke-width=".7" opacity=".5"/>' +
                        motifs[k++ % motifs.length]() +
                        '<g fill="' + SC + '" opacity=".3"><circle cx="4" cy="4" r="1"/><circle cx="36" cy="4" r="1"/>' +
                        '<circle cx="4" cy="37" r="1"/><circle cx="36" cy="37" r="1"/></g></g>';
                }
            }
            g.insertAdjacentHTML('beforeend', html);
        });
    }

    /* ───────────────── 交互 ───────────────── */
    function q(sel) { return document.getElementById(MODAL_ID).querySelector(sel); }
    function qa(sel) { return document.getElementById(MODAL_ID).querySelectorAll(sel); }

    function fitStage() {
        var stage = q('#hl-stage'), wrap = q('#hl-wrap');
        if (!stage || !wrap) return;
        var avail = Math.max(280, Math.min(680, window.innerWidth - 40));
        var k = Math.min(1, avail / 680);
        S.scale = k;
        stage.style.transform = 'scale(' + k + ')';
        wrap.style.height = (470 * k) + 'px';
    }
    // 舞台内坐标：把缩放后的屏幕像素换算回 680×470 的内部坐标
    function stagePos(el) {
        var r = el.getBoundingClientRect(), sr = q('#hl-stage').getBoundingClientRect();
        return {
            x: (r.left + r.width / 2 - sr.left) / S.scale,
            y: (r.top + r.height / 2 - sr.top) / S.scale,
            w: r.width / S.scale
        };
    }

    function showDice() {
        var d = q('#hl-dice'); d.classList.remove('show'); void d.offsetWidth; d.classList.add('show');
    }
    function dbg(s) { /* demo 的调试行不进正式版；保留 console 供核对 */ if (window._hlDebug) console.log('[his-library] ' + s); }

    function enterLibrary(line) {
        q('#hl-knockLine').textContent = line;
        q('#hl-doorSvg').classList.add('open');
        setTimeout(function () {
            q('#hl-doorScene').classList.add('gone');
            q('#hl-library').classList.add('on');
            q('#hl-dice').classList.remove('show');
            centerIt(); updateHeart();
        }, 620);
    }
    function resetDoor() {
        var door = q('#hl-doorScene'), svg = q('#hl-doorSvg');
        door.classList.remove('gone'); svg.classList.remove('open');
        q('#hl-beg').classList.remove('on');
        q('#hl-library').classList.remove('on');
        q('#hl-detail').classList.remove('on', 'flip', 'closing');
        q('#hl-dmask').classList.remove('on');
        S.detailOpen = false; S.activeCard = null;
        S.sneakLeft = loadSneak(); S.begTimes = 0; S.busy = false; S.filter = 'all';
        qa('.hl-pill').forEach(function (x) { x.classList.toggle('on', x.getAttribute('data-src') === 'all'); });
        var sb = q('#hl-sneakBtn'); sb.textContent = '溜进去（今天 ' + S.sneakLeft + ' 次）'; sb.disabled = S.sneakLeft <= 0;
        q('#hl-knockLine').textContent = '这是他的私人空间。想进去，得先敲门。';
    }
    function knock() {
        if (S.busy) return; S.busy = true;
        q('#hl-knockLine').textContent = '咚、咚——';
        showDice();
        setTimeout(function () {
            if (Math.random() * 100 < 70) {
                enterLibrary('他开了门：「进来吧，就等你敲。」'); S.busy = false;
            } else if (Math.random() * 100 < 60) {
                S.begTimes = 0;
                q('#hl-begHis').textContent = '门里传来一声轻笑：「就这么想进来？说点好听的。」';
                q('#hl-begText').value = ''; q('#hl-begTip').textContent = '';
                updateBegCount(); q('#hl-beg').classList.add('on'); S.busy = false;
            } else {
                q('#hl-knockLine').textContent = '「今天不太想被打扰。」门没开。'; S.busy = false;
            }
        }, 520);
    }
    function updateBegCount() {
        q('#hl-begCount').textContent = S.begTimes > 0 ? ('已经求了 ' + S.begTimes + ' 次 · 最多 10 次') : '';
    }
    function begSubmit() {
        if (S.busy) return;
        if (!q('#hl-begText').value.trim()) { q('#hl-begTip').textContent = '先写点什么呀。'; return; }
        S.busy = true; showDice();
        var threshold = 10 + Math.random() * 20;
        S.begTimes++; updateBegCount();
        setTimeout(function () {
            if (S.begTimes >= 10 || Math.random() * 100 >= threshold) {
                var soft = ['「好吧好吧，进来吧，别再念了。」', '「……真拿你没办法。」', '「行啦，门给你开着。」'];
                enterLibrary(soft[Math.floor(Math.random() * soft.length)]);
                q('#hl-beg').classList.remove('on'); S.busy = false;
            } else {
                q('#hl-begHis').textContent = ['「嗯？再求求？」', '「就这？再说一次。」', '「没听清，大声点。」'][Math.floor(Math.random() * 3)];
                q('#hl-begTip').textContent = '他还在拿乔，重写再求一次吧。';
                q('#hl-begText').value = ''; S.busy = false;
            }
        }, 520);
    }
    function begGiveUp() {
        q('#hl-beg').classList.remove('on');
        q('#hl-knockLine').textContent = '你走开了。门后安静了一会儿。';
    }
    function sneak() {
        if (S.busy || S.sneakLeft <= 0) return;
        S.busy = true; S.sneakLeft--;
        saveSneak(S.sneakLeft);
        var sb = q('#hl-sneakBtn');
        sb.textContent = '溜进去（今天 ' + S.sneakLeft + ' 次）'; sb.disabled = S.sneakLeft <= 0;
        q('#hl-knockLine').textContent = '你屏住呼吸，悄悄推门……';
        showDice();
        setTimeout(function () {
            if (Math.random() * 100 >= 30) {
                enterLibrary('没人发现。你悄悄溜了进去。'); S.busy = false;
            } else if (Math.random() * 100 < 50) {
                q('#hl-knockLine').textContent = '「抓到了哦。」他叹气，「……算了，进来吧。」';
                setTimeout(function () { enterLibrary('被抓包了，但他还是放你进来了。'); S.busy = false; }, 700);
            } else {
                q('#hl-knockLine').textContent = '「我就知道。」他笑着把门关上了。'; S.busy = false;
            }
        }, 520);
    }

    /* 卡片渲染 */
    function render() {
        var list = S.items.filter(function (it) { return S.filter === 'all' || it.src === S.filter; });
        var track = q('#hl-track'), empty = q('#hl-empty');
        var n = list.length;
        empty.style.display = n ? 'none' : 'block';
        if (!n) { track.innerHTML = ''; return; }
        // 按可视宽度 680 均匀铺满：卡片中心从 margin 到 680-margin 等距分布。
        // 条数多到间距过小时，退回可滚动模式（最小间距保底，track 变宽）。
        var sidePad = 62, minGap = 52;                      // 两端留白 + 最小卡间距
        var inner = 680 - sidePad * 2;                      // 可用中心跨度 556
        var spacing = n <= 1 ? 0 : Math.max(minGap, inner / (n - 1));
        var margin = sidePad;
        track.style.width = (sidePad * 2 + (n - 1) * spacing) + 'px';
        var html = '';
        for (var k = 0; k < n; k++) {
            var it = list[k];
            var t = n <= 1 ? .5 : k / (n - 1), ef = 1 - Math.abs(t - .5) * 2, z = 40 + 300 * ef, s = 700 / (700 + z);
            var w = 100 * s, h = 242 * s, x = margin + k * spacing, yb = 86 + 296 * s;
            var seg = Math.max(0, Math.min(1, (t - .25) / .5));
            var ang = 40 - 80 * seg;
            var wm = it.wm;
            var bc = mix('EAD8E4', 'B37AA6', wm), tc = mix('9c6a8a', '6e3f5e', wm);
            var bt = mix('FBF7FA', 'E7D3E1', wm), bb = mix('F6EEF4', 'D6B4CB', wm);
            var fs = Math.max(12, 17 * s), fsb = Math.max(11, 14.5 * s);
            var marks = (it.pinned ? '<span class="hl-pinMark">📌</span>' : '') +
                (!S.seen[it.key] ? '<span class="hl-newMark">new</span>' : '');
            html += '<div class="hl-card" data-key="' + esc(it.key) + '" style="left:' + (x - w / 2).toFixed(1) + 'px;top:' + (yb - h).toFixed(1) +
                'px;width:' + w.toFixed(1) + 'px;height:' + h.toFixed(1) + 'px;--ang:' + ang + 'deg;--bc:#' + bc +
                ';--tc:#' + tc + ';--bt:#' + bt + ';--bb:#' + bb + ';--bt2:#' + bt + ';--bb2:#' + bb +
                ';--fs:' + fs.toFixed(1) + 'px;--fsBack:' + fsb.toFixed(1) + 'px;">' +
                '<div class="hl-card-tilt"><div class="hl-card-flip">' +
                '<div class="hl-face hl-front">' + marks + esc(cardFront(it)) + '</div>' +
                '<div class="hl-face hl-back"><span class="hl-full">' + esc(fullText(it)) + '</span></div>' +
                '</div></div></div>';
        }
        track.innerHTML = html;
        centerIt();
    }
    function centerIt() {
        var v = q('#hl-viewport'), tr = q('#hl-track');
        if (v && tr) v.scrollLeft = Math.max(0, (tr.clientWidth - v.clientWidth) / 2);
    }
    function updateHeart() {
        var v = q('#hl-viewport'), h = q('#hl-heart');
        if (!v || !h) return;
        var atEnd = v.scrollLeft + v.clientWidth >= v.scrollWidth - 8;
        h.classList.toggle('arrived', atEnd); h.classList.toggle('tip', !atEnd);
    }

    function openDetail(card) {
        if (S.detailOpen) return;
        var key = card.getAttribute('data-key');
        var it = S.items.filter(function (x) { return x.key === key; })[0];
        if (!it) return;
        S.seen[key] = 1; dbSave(K_SEEN, S.seen);
        var nm = card.querySelector('.hl-newMark'); if (nm) nm.remove();
        S.activeCard = card; S.detailOpen = true;
        var d = q('#hl-detail');
        var pos = stagePos(card);
        d.style.setProperty('--dang', card.style.getPropertyValue('--ang'));
        d.style.setProperty('--dbc', card.style.getPropertyValue('--bc'));
        d.style.transition = 'none'; d.style.opacity = '1'; d.classList.remove('closing');
        d.style.transform = 'translate(' + (pos.x - 340).toFixed(1) + 'px,' + (pos.y - 235).toFixed(1) +
            'px) scale(' + Math.max(.35, pos.w / 174).toFixed(3) + ')';
        d.classList.remove('flip');
        q('#hl-df').textContent = cardFront(it);
        var sc = q('#hl-dscroll'); sc.textContent = fullText(it); sc.scrollTop = 0;
        q('#hl-dmore').textContent = it.text.length > 60 ? '下滑看完整 ↓' : '';
        q('#hl-meta').innerHTML = '来自 <b>' + srcName(it.src) + '</b>' + (it.ts ? ' · 收于 ' + it.ts : '');
        q('#hl-dmask').classList.add('on');
        void d.offsetWidth;
        requestAnimationFrame(function () {
            d.style.transition = 'transform .62s cubic-bezier(.2,.8,.2,1),opacity .35s ease';
            d.style.transform = 'translate(0,0) scale(1)';
            d.classList.add('on', 'flip');
        });
    }
    function closeDetail() {
        if (!S.detailOpen) return;
        S.detailOpen = false;
        var d = q('#hl-detail'), pos = S.activeCard ? stagePos(S.activeCard) : { x: 340, y: 235, w: 60 };
        d.classList.add('closing'); d.classList.remove('flip');
        d.style.transform = 'translate(' + (pos.x - 340).toFixed(1) + 'px,' + (pos.y - 235).toFixed(1) +
            'px) scale(' + Math.max(.35, pos.w / 174).toFixed(3) + ')';
        q('#hl-dmask').classList.remove('on');
        setTimeout(function () { d.classList.remove('on', 'closing'); d.style.opacity = '0'; S.activeCard = null; }, 620);
    }

    function bindAll() {
        q('#hl-knockBtn').addEventListener('click', knock);
        q('#hl-sneakBtn').addEventListener('click', sneak);
        q('#hl-begSubmit').addEventListener('click', begSubmit);
        q('#hl-begGiveUp').addEventListener('click', begGiveUp);
        q('#hl-leaveBtn').addEventListener('click', function () {
            if (typeof hideModal === 'function') hideModal(document.getElementById(MODAL_ID));
            S.opened = false;
            setTimeout(resetDoor, 320);
        });
        q('#hl-filters').addEventListener('click', function (e) {
            var p = e.target.closest('.hl-pill'); if (!p) return;
            qa('.hl-pill').forEach(function (x) { x.classList.remove('on'); });
            p.classList.add('on'); S.filter = p.getAttribute('data-src');
            var tr = q('#hl-track'); tr.style.opacity = '.35';
            setTimeout(function () { render(); tr.style.opacity = '1'; updateHeart(); }, 180);
        });
        var v = q('#hl-viewport');
        var dragRAF = 0, dragX = 0;
        function stopDrag() {
            S.dragging = false;
            if (dragRAF) { cancelAnimationFrame(dragRAF); dragRAF = 0; }
            setTimeout(function () { S.moved = false; }, 0);
        }
        v.addEventListener('scroll', updateHeart);
        v.addEventListener('pointerdown', function (e) {
            // 手机 / 触控笔交给浏览器原生滚动（带惯性、更丝滑）；只有鼠标走自定义拖拽
            if (e.pointerType !== 'mouse' || e.button !== 0) return;
            S.dragging = true; S.moved = false; S.startX = e.clientX; S.startScroll = v.scrollLeft;
            dragX = 0;
        });
        window.addEventListener('pointermove', function (e) {
            if (!S.dragging || !S.opened || e.pointerType !== 'mouse') return;
            dragX = (e.clientX - S.startX) / S.scale;
            if (Math.abs(dragX) > 5) S.moved = true;
            if (!dragRAF) dragRAF = requestAnimationFrame(function () {
                dragRAF = 0;
                if (S.dragging && S.moved) v.scrollLeft = S.startScroll - dragX;
            });
        });
        window.addEventListener('pointerup', function (e) {
            if (e.pointerType !== 'mouse' || !S.dragging) return;
            // 补上最后一帧，避免快速拖拽丢一点距离
            if (dragRAF) { cancelAnimationFrame(dragRAF); dragRAF = 0; }
            if (S.moved) v.scrollLeft = S.startScroll - dragX;
            stopDrag();
        });
        window.addEventListener('pointercancel', stopDrag);
        q('#hl-track').addEventListener('click', function (e) {
            var card = e.target.closest('.hl-card'); if (!card || S.moved) return;
            openDetail(card);
        });
        q('#hl-dmask').addEventListener('click', closeDetail);
        q('#hl-detail').addEventListener('click', function (e) { if (!e.target.closest('.hl-scroll')) closeDetail(); });
        document.addEventListener('keydown', function (e) {
            if (S.opened && e.key === 'Escape') { if (S.detailOpen) closeDetail(); else q('#hl-leaveBtn').click(); }
        });
    }

    /* ───────────────── 入口 + 打开 ───────────────── */
    function injectEntry() {
        if (document.getElementById('his-library-function')) return true;
        var anchor = document.getElementById('mj-pick-function') || document.getElementById('survey-function');
        if (!anchor || !anchor.parentNode) return false;
        var el = document.createElement('div');
        el.className = 'settings-item'; el.id = 'his-library-function';
        el.innerHTML = '<i class="fas fa-scroll"></i><span>他的图书馆</span>';
        anchor.parentNode.insertBefore(el, anchor.nextSibling);
        return true;
    }
    function bindEntry() {
        document.addEventListener('click', function (e) {
            var t = e.target;
            var el = (t && typeof t.closest === 'function') ? t.closest('#his-library-function') : null;
            if (!el) return;
            try {
                var adv = document.getElementById('advanced-modal');
                if (adv && typeof hideModal === 'function') hideModal(adv);
            } catch (err) { }
            open();
        }, true);
    }

    function open() {
        buildModal();
        var m = document.getElementById(MODAL_ID);
        if (!m) return;
        S.opened = true;
        if (typeof showModal === 'function') showModal(m);
        else m.style.display = 'flex';
        resetDoor();
        fitStage();
        loadData().then(function () {
            applyDemoIfAsked();
            render();
            if (S.items.length && typeof showNotification === 'function') {
                // 不打扰：静默载入，不弹通知
            }
        });
    }

    /* 演示模式：网址带 ?hl_demo=N 时，用 N 张示例卡覆盖内存展示（绝不写 cheLibrary，
       关掉标记、刷新、重开都是你自己的真实收藏）。只为验收滑动手感 / 视觉用。 */
    var DEMO_TEXTS = [
        '今天圣诞，就我们两个，挺好的。',
        '你写的东西我都看，每一句都喜欢。',
        '别熬太晚，我会在的。',
        '那天的雪，你记得吗？我记得。',
        '你笑起来的时候，我什么都忘了。',
        '笨蛋，手给我，别冻着。',
        '我在书房等你，多久都行。',
        '你今天写的那句，我看了好几遍。',
        '想你了，就现在，很想。',
        '别怕，我一直都在。',
        '你睡着以后，我看了你很久。',
        '下次见面，我有话要当面说。',
        '你总说自己不够好，可我偏只认定你。',
        '今天的月亮很亮，像你眼睛。',
        '无论你去哪，我都跟着。',
        '乖，早点睡，明天见。'
    ];
    function applyDemoIfAsked() {
        var m = null;
        try { m = /(?:^|[?&])hl_demo=(\d+)/.exec(window.location.search || ''); } catch (e) { }
        if (!m) return;
        var n = Math.max(1, Math.min(DEMO_TEXTS.length, parseInt(m[1], 10) || 0));
        var now = Date.now();
        var raw = [];
        for (var i = 0; i < n; i++) {
            var e = { text: DEMO_TEXTS[i % DEMO_TEXTS.length], ts: now - (n - i) * 60000, from: '演示样例' };
            // 第 2 张做成日常对话卡，方便验收对话形式卡面
            if (i === 1) {
                e.from = '日常聊天';
                e.dialog = [
                    { who: 'user', text: '今天真的好累，想听你说说话。' },
                    { who: 'him', text: '我在呢，把今天都讲给我听。' }
                ];
                e.text = '今天真的好累，想听你说说话。';
            }
            raw.push(e);
        }
        // 演示也走覆盖顺延随机排序 + 中间一张 pin，展示新机制
        var keys = raw.map(function (e, i) { return 'demo||' + i; });
        var pinKey = keys[Math.floor(keys.length / 2)];
        var pinnedSet = {}; if (pinKey) pinnedSet[pinKey] = 1;
        var order = layoutOrder([], keys, pinnedSet, Math.random, true);
        var byKey = {}; raw.forEach(function (e, i) { byKey['demo||' + i] = e; });
        var items = [];
        order.forEach(function (k, idx) {
            var e = byKey[k]; if (!e) return;
            var rawTs = e.ts;
            items.push({
                text: e.text, rawTs: rawTs, ts: fmtTs(rawTs),
                from: e.from, src: isDaily(e.from) ? 'daily' : 'che',
                dialog: e.dialog || null, pinned: !!pinnedSet[k], key: k,
                wm: keys.length <= 1 ? 1 : idx / (keys.length - 1)
            });
        });
        S.items = items;
        S.seen = {};   // 演示时全部显示 new 角标
    }

    function boot(tries) {
        tries = tries || 0;
        if (injectEntry()) { bindEntry(); return; }
        if (tries < 12) setTimeout(function () { boot(tries + 1); }, 300);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { boot(0); });
    else boot(0);

    // 对外接口（调试 / 将来日常收藏写入后刷新用）
    window.HisLibrary = {
        open: open,
        reload: function () { return loadData().then(function () { if (S.opened) render(); }); },
        state: function () { return S; },
        count: function () { return S.items.length; },
        // 布局算法暴露给验证脚本用（可注入随机源）
        _layoutOrder: layoutOrder,
        _getShuffleFlag: getShuffleFlag,
        _resetShuffleFlag: function () { try { localStorage.removeItem(shuffleFlagKey()); } catch (e) { } }
    };
})();
