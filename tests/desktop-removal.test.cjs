// Run with: node --test --test-isolation=none tests/desktop-removal.test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(`${__dirname}/../contents/code/main.js`, "utf8");

function signal()
{
    const handlers = [];
    return {
        connect(fn) { handlers.push(fn); },
        emit(...args) { handlers.forEach(fn => fn(...args)); }
    };
}

function setup(animationTime = 700, asyncFullscreen = false, config = {})
{
    const timers = [], windows = [], deleted = new Set(), panelCalls = [];
    let nextId = 0;
    let currentDesktop;
    const workspace = {
        desktops: [], screens: [{}], windowAdded: signal(), windowActivated: signal(),
        desktopsChanged: signal(), currentDesktopChanged: signal(),
        currentActivity: config.activity ?? "", currentActivityChanged: signal(),
        setActivity(activity) {
            this.currentActivity = activity;
            this.currentActivityChanged.emit(activity);
        },
        get currentDesktop() { return currentDesktop; },
        set currentDesktop(desktop) {
            assert.ok(this.desktops.includes(desktop), "Invalid current desktop");
            if (desktop === currentDesktop) return;
            const previous = currentDesktop;
            currentDesktop = desktop;
            this.currentDesktopChanged.emit(previous);
        },
        windowList() { return windows; },
        clientArea() { return { width: 1920, height: 1080 }; },
        raiseWindow() {},
        createDesktop(index, name) {
            if (this.desktops.length >= (config.desktopLimit ?? Infinity)) return;
            const desktop = new Proxy({
                id: `desktop-${++nextId}`, name,
                get x11DesktopNumber() { return workspace.desktops.indexOf(desktop) + 1; }
            }, {
                get(target, key) {
                    assert.ok(!deleted.has(desktop), "Read from a deleted desktop");
                    return target[key];
                },
                set(target, key, value) {
                    assert.ok(!deleted.has(desktop), "Write to a deleted desktop");
                    target[key] = value;
                    return true;
                }
            });
            this.desktops.splice(index, 0, desktop);
            this.desktopsChanged.emit();
        },
        removeDesktop(desktop) {
            const index = this.desktops.indexOf(desktop);
            assert.ok(index >= 0, "Removing an already deleted desktop");
            if (this.desktops.length === 1) return;
            this.desktops.splice(index, 1);
            const fallback = this.desktops[Math.min(index, this.desktops.length - 1)];
            if (this.currentDesktop === desktop) this.currentDesktop = fallback;
            for (const window of windows) {
                if (window.desktops.includes(desktop)) window.desktops = [fallback];
            }
            // KWin emits the list change before destroying the removed QObject.
            this.desktopsChanged.emit();
            deleted.add(desktop);
        },
        setDesktopCount(count) {
            assert.ok(count >= 1 && count < this.desktops.length);
            // KWin truncates the full list before emitting individual removals.
            const removed = this.desktops.splice(count);
            if (removed.includes(this.currentDesktop)) this.currentDesktop = this.desktops.at(-1);
            for (const desktop of removed) {
                for (const window of windows) {
                    if (window.desktops.includes(desktop)) {
                        const index = Math.min(this.desktops.length - 1, count + removed.indexOf(desktop));
                        window.desktops = [this.desktops[index]];
                    }
                }
                this.desktopsChanged.emit();
                deleted.add(desktop);
            }
        }
    };
    workspace.createDesktop(0, "User desktop");
    workspace.currentDesktop = workspace.desktops[0];
    // Desktops and windows that exist before the script starts.
    if (config.before) config.before(workspace, addWindow);
    const context = vm.createContext({
        workspace, KWin: { MaximizeArea: 0 }, print() {},
        callDBus(...args) { panelCalls.push(args); },
        readConfig(key, fallback) {
            return key === "smoothAnimationTime" ? animationTime : (config[key] ?? fallback);
        },
        QTimer: class {
            constructor() { this.timeout = signal(); }
            start() { timers.push(() => this.timeout.emit()); }
        }
    });
    vm.runInContext(source, context);
    function addWindow(id, skipTaskbar = false, resourceClass = id)
    {
        let desktops = [workspace.currentDesktop], closed = false;
        let maximizedMode = 0, fullScreen = false;
        const window = {
            internalId: id, caption: id, resourceClass, normalWindow: true,
            maximizable: true, fullScreenable: true, width: 800, height: 600,
            minimized: false, skipTaskbar,
            activities: workspace.currentActivity ? [workspace.currentActivity] : [],
            activitiesChanged: signal(),
            setActivities(...activities) {
                this.activities = activities;
                this.activitiesChanged.emit();
            },
            get maximizeMode() { return maximizedMode; },
            setMaximize(vertically, horizontally) {
                const mode = (vertically ? 1 : 0) | (horizontally ? 2 : 0);
                if (mode === maximizedMode) return;
                this.maximizedAboutToChange.emit(mode);
                maximizedMode = mode;
            },
            get fullScreen() { return fullScreen; },
            set fullScreen(value) {
                const apply = () => {
                    if (fullScreen === value) return;
                    fullScreen = value;
                    this.fullScreenChanged.emit();
                };
                if (asyncFullscreen) timers.push(apply);
                else apply();
            },
            maximizedAboutToChange: signal(), minimizedChanged: signal(),
            interactiveMoveResizeStarted: signal(), interactiveMoveResizeFinished: signal(), move: false,
            fullScreenChanged: signal(), captionChanged: signal(), closed: signal(),
            get desktops() { return desktops; },
            set desktops(value) {
                assert.ok(!closed, "Moving a closed window");
                assert.ok(value.every(desktop => workspace.desktops.includes(desktop)), "Invalid destination desktop");
                desktops = Array.from(value);
            },
            get onAllDesktops() { return desktops.length === 0; },
            set onAllDesktops(value) {
                assert.ok(!closed, "Changing a closed window");
                if (value) desktops = [];
                else if (desktops.length === 0) desktops = [workspace.currentDesktop];
            },
            close() {
                this.closed.emit();
                windows.splice(windows.indexOf(this), 1);
                closed = true;
            }
        };
        windows.push(window);
        workspace.windowAdded.emit(window);
        return window;
    }
    return {
        workspace, addWindow, panelCalls,
        get locked() { return vm.runInContext("Boolean(panelVisibilityLock)", context); },
        get pendingTimers() { return vm.runInContext("pendingTimers.size", context); },
        step() { assert.ok(timers.length); timers.shift()(); },
        flush() { while (timers.length) timers.shift()(); }
    };
}

// Activity "A" has a maximized window on "own", its dedicated desktop, next
// to the regular desktop "home".
function setupActivities(config = {})
{
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A", ...config });
    const ws = h.workspace, home = ws.currentDesktop;
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    const own = ws.desktops[1];
    assert.deepEqual(ws.desktops, [home, own]);
    assert.deepEqual(a.desktops, [own]);
    return { h, ws, home, own, a };
}

test("a desktop dedicated in another activity is reused", () => {
    const { h, ws, home, own, a } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    h.flush();
    assert.deepEqual(b.desktops, [own], "The desktop is regular in this activity");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(ws.desktops, [home, own], "No new desktop is created");
    assert.deepEqual(b.desktops, [own]);
    const intruder = h.addWindow("intruder");
    h.flush();
    assert.deepEqual(intruder.desktops, [home], "The desktop is exclusive in this activity, too");
    assert.deepEqual(a.desktops, [own]);
});

for (const keepHome of [true, false])
{
    test(`a regular desktop with windows of another activity only is reused: other regular desktop=${keepHome}`, () => {
        const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A" });
        const ws = h.workspace, home = ws.currentDesktop;
        ws.createDesktop(1, "D2");
        const d2 = ws.desktops[1];
        ws.currentDesktop = d2;
        const other = h.addWindow("other");
        ws.setActivity("B");
        const b = h.addWindow("b");
        b.setMaximize(true, true);
        h.flush();
        assert.deepEqual(ws.desktops, [home, d2]);
        assert.deepEqual(b.desktops, [d2]);
        assert.equal(d2.name, "b");
        if (!keepHome) ws.removeDesktop(home);
        b.setMaximize(false, false);
        h.flush();
        assert.ok(ws.desktops.includes(d2), "The other activity keeps its desktop");
        assert.deepEqual([b.desktops, other.desktops], [[keepHome ? home : d2], [d2]]);
        assert.equal(ws.desktops.length, keepHome ? 2 : 1);
        assert.equal(d2.name, "D2");
        other.close();
        h.flush();
        assert.ok(ws.desktops.includes(d2), "A desktop the user created is not removed");
    });
}

for (const action of ["restore", "close", "minimize"])
{
    test(`a desktop shared with another activity survives: ${action}`, () => {
        const { h, ws, home, own, a } = setupActivities();
        ws.setActivity("B");
        const b = h.addWindow("b");
        b.setMaximize(true, true);
        h.flush();
        assert.deepEqual(b.desktops, [own]);
        if (action === "restore") b.setMaximize(false, false);
        else if (action === "close") b.close();
        else { b.minimized = true; b.minimizedChanged.emit(); }
        h.flush();
        assert.deepEqual(ws.desktops, [home, own]);
        assert.deepEqual(a.desktops, [own]);
        assert.equal(a.maximizeMode, 3);
        if (action !== "close") assert.deepEqual(b.desktops, [home]);
        ws.setActivity("A");
        ws.currentDesktop = own;
        assert.equal(own.name, "a");
        a.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home], "The last user removes it");
        assert.deepEqual(a.desktops, [home]);
    });
}

test("a dedicated desktop with regular windows of another activity becomes regular", () => {
    const { h, ws, home, own, a } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    assert.deepEqual(b.desktops, [own]);
    ws.setActivity("A");
    a.setMaximize(false, false);
    h.flush();
    assert.deepEqual(a.desktops, [home]);
    assert.deepEqual(ws.desktops, [home, own]);
    assert.deepEqual(b.desktops, [own]);
    assert.equal(own.name, "Desktop 2");
});

// Activity "A" has a regular window on d1 and a maximized one on d2.
function setupOccupied(config = {})
{
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A", ...config });
    const ws = h.workspace, d1 = ws.currentDesktop;
    const other = h.addWindow("other"), a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    const d2 = ws.desktops[1];
    ws.setActivity("B");
    ws.currentDesktop = d1;
    return { h, ws, d1, d2, a, other };
}

test("maximizing on an occupied desktop uses a desktop that another activity created", () => {
    const { h, ws, d1, d2, a } = setupOccupied();
    const regular = h.addWindow("regular"), b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(ws.desktops, [d1, d2], "No new desktop is created");
    assert.deepEqual([b.desktops, a.desktops, regular.desktops], [[d2], [d2], [d1]]);
    assert.equal(ws.currentDesktop, d2);
    assert.equal(d2.name, "b");
    const c = h.addWindow("c");
    c.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 3, "A second window gets a new desktop");
    ws.currentDesktop = d2;
    b.setMaximize(false, false);
    h.flush();
    assert.ok(ws.desktops.includes(d2));
    assert.deepEqual(a.desktops, [d2]);
    assert.equal(a.maximizeMode, 3);
});

test("both activities can fill the desktops the other one created", () => {
    const { h, ws, d1, d2, a } = setupOccupied();
    h.addWindow("regular");
    const b = h.addWindow("b"), c = h.addWindow("c");
    b.setMaximize(true, true);
    h.flush();
    ws.currentDesktop = d1;
    c.setMaximize(true, true);
    h.flush();
    const d3 = ws.desktops[2];
    assert.equal(ws.desktops.length, 3);
    assert.deepEqual([c.desktops, b.desktops], [[d2], [d3]], "The new window is next to the current desktop");
    ws.setActivity("A");
    ws.currentDesktop = d1;
    const a2 = h.addWindow("a2");
    a2.setMaximize(true, true);
    h.flush();
    assert.deepEqual(ws.desktops, [d1, d2, d3]);
    assert.deepEqual([a2.desktops, a.desktops], [[d2], [d3]]);
});

test("the nearest following desktop is shared first", () => {
    const { h, ws, d1, d2 } = setupOccupied();
    h.addWindow("regular");
    ws.setActivity("A");
    const a2 = h.addWindow("a2");
    a2.setMaximize(true, true);
    h.flush();
    const nearest = a2.desktops[0];
    assert.equal(ws.desktops.length, 3);
    assert.equal(ws.desktops[1], nearest);
    ws.setActivity("B");
    ws.currentDesktop = d1;
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(b.desktops, [nearest]);
});

// Starts restoring a window of the current activity onto the desktop, which
// stays its destination until the timers run.
function startRestoreOnto(h, desktop)
{
    const ws = h.workspace, back = ws.currentDesktop;
    ws.currentDesktop = desktop;
    const c = h.addWindow("c"), companion = h.addWindow("companion");
    c.setMaximize(true, true);
    h.flush();
    companion.close();
    c.setMaximize(false, false);
    ws.currentDesktop = back;
    return c;
}

for (const reason of ["occupied", "incoming window", "unused", "all activities", "option disabled"])
{
    test(`a desktop of another activity is not shared: ${reason}`, () => {
        const { h, ws, d1, d2, a } = setupOccupied({ reuseOtherActivityDesktops: reason !== "option disabled" });
        h.addWindow("regular");
        const b = h.addWindow("b");
        if (reason === "occupied") h.addWindow("minimized").desktops = [d2];
        if (reason === "unused")
        {
            // A desktop that is empty in every activity is the user's own.
            a.close();
            ws.createDesktop(1, "Empty");
        }
        if (reason === "all activities") b.activities = [];
        if (reason === "incoming window") startRestoreOnto(h, d2);
        const existing = Array.from(ws.desktops);
        b.setMaximize(true, true);
        h.flush();
        assert.ok(!existing.includes(b.desktops[0]), "It gets a new desktop");
    });
}

test("a desktop is kept for a window of another activity that is on its way there", () => {
    const { h, ws, d2, a } = setupOccupied();
    const c = startRestoreOnto(h, d2);
    a.close();
    h.flush();
    assert.ok(ws.desktops.includes(d2));
    assert.deepEqual(c.desktops, [d2], "It is restored next to its own desktop, onto the one of the other activity");
});

test("a fullscreen window uses a desktop of another activity, too", () => {
    const { h, ws, d1, d2 } = setupOccupied();
    h.addWindow("regular");
    const b = h.addWindow("b");
    b.fullScreen = true;
    h.flush();
    assert.deepEqual(ws.desktops, [d1, d2]);
    assert.deepEqual(b.desktops, [d2]);
    b.fullScreen = false;
    h.flush();
    assert.deepEqual(ws.desktops, [d1, d2]);
    assert.deepEqual(b.desktops, [d1]);
});

// Two activities, each with a regular window on the first desktop. Windows
// are maximized from there.
function setupRows(config = {})
{
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A", ...config });
    const ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regularA");
    ws.setActivity("B");
    h.addWindow("regularB");
    ws.setActivity("A");
    return {
        h, ws, home,
        pos: w => ws.desktops.indexOf(w.desktops[0]) + 1,
        maximize(id)
        {
            ws.currentDesktop = home;
            const w = h.addWindow(id);
            w.setMaximize(true, true);
            h.flush();
            return w;
        }
    };
}

test("a new dedicated desktop does not leave a gap in another activity", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    const b1 = maximize("b1"), b2 = maximize("b2");
    assert.equal(ws.desktops.length, 3, "Both activities use the same two desktops");
    assert.deepEqual([pos(b2), pos(b1)], [2, 3]);
    const before = [b1.desktops[0], b2.desktops[0]];
    ws.setActivity("A");
    const a3 = maximize("a3");
    assert.deepEqual([pos(a3), pos(a2), pos(a1)], [2, 3, 4], "The new window is next to the current desktop");
    assert.deepEqual(ws.desktops.map(d => d.name).slice(1), ["a3", "a2", "a1"]);
    assert.deepEqual([b1.desktops[0], b2.desktops[0]], before, "The windows of the other activity stay where they are");
    assert.deepEqual([pos(b2), pos(b1)], [2, 3], "and keep their positions");
    assert.equal(ws.desktops.length, 4);
    ws.setActivity("B");
    assert.deepEqual(ws.desktops.map(d => d.name).slice(1, 3), ["b2", "b1"]);
});

for (const action of ["restore", "close"])
{
    test(`giving up a desktop that another activity keeps closes the gap: ${action}`, () => {
        const { h, ws, home, pos, maximize } = setupRows();
        const a1 = maximize("a1"), a2 = maximize("a2");
        ws.setActivity("B");
        const b1 = maximize("b1"), b2 = maximize("b2");
        const before = [b1.desktops[0], b2.desktops[0]];
        ws.setActivity("A");
        const a3 = maximize("a3");
        assert.equal(ws.desktops.length, 4);
        if (action === "restore") a3.setMaximize(false, false);
        else a3.close();
        h.flush();
        assert.equal(ws.currentDesktop, home);
        assert.deepEqual([pos(a2), pos(a1)], [2, 3], "The windows that followed move back");
        assert.equal(ws.desktops.length, 3, "The last desktop is not needed anymore");
        assert.deepEqual([b1.desktops[0], b2.desktops[0]], before);
        assert.deepEqual(ws.desktops.map(d => d.name).slice(1), ["a2", "a1"]);
    });
}

test("a desktop that was kept by another activity is not left with a gap behind it if its window has company", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    maximize("b1");
    ws.setActivity("A");
    const a3 = maximize("a3");
    const companion = h.addWindow("companion", false, "a3");
    assert.deepEqual(companion.desktops, a3.desktops);
    a3.setMaximize(false, false);
    h.flush();
    assert.deepEqual([pos(companion), pos(a2), pos(a1)], [2, 3, 4], "The desktop is not free, so nothing moves back");
});

test("the windows that follow keep their order if one of them cannot move on", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    const a1 = maximize("a1");
    h.addWindow("companion", false, "a1");
    const a2 = maximize("a2"), a3 = maximize("a3");
    assert.deepEqual([pos(a3), pos(a2), pos(a1)], [2, 3, 4]);
});

test("a regular desktop that windows moved on to gets its name back when they move back", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    const a1 = maximize("a1");
    ws.createDesktop(2, "Mine");
    const mine = ws.desktops[2];
    ws.setActivity("B");
    ws.currentDesktop = mine;
    h.addWindow("regularOnMine");
    const b1 = maximize("b1");
    ws.setActivity("A");
    const a2 = maximize("a2");
    assert.deepEqual(a1.desktops, [mine], "It is free in this activity and takes the window that follows");
    assert.equal(ws.desktops.length, 3);
    ws.currentDesktop = a2.desktops[0];
    a2.setMaximize(false, false);
    h.flush();
    assert.equal(pos(a1), 2);
    assert.deepEqual(ws.desktops.map(d => d.name).slice(1), ["a1", "Mine"]);
});

test("a new last desktop is removed once nobody uses it", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    const last = a1.desktops[0];
    assert.equal(pos(a1), 3);
    ws.setActivity("B");
    ws.currentDesktop = last;
    const b = h.addWindow("b");
    assert.deepEqual(b.desktops, [last]);
    a1.close();
    h.flush();
    assert.ok(ws.desktops.includes(last), "The regular window of the other activity keeps it");
    b.close();
    h.flush();
    assert.equal(ws.desktops.length, 2);
    assert.equal(pos(a2), 2);
});

test("a window that is still on its way is not moved on", () => {
    const { h, ws, home, pos } = setupRows();
    const a1 = h.addWindow("a1"), a2 = h.addWindow("a2");
    a1.setMaximize(true, true);
    ws.currentDesktop = home;
    a2.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 3);
    assert.notEqual(pos(a1), pos(a2));
    assert.ok(pos(a1) > 1 && pos(a2) > 1);
});

test("a free desktop of another activity is used before a new last desktop", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    ws.setActivity("B");
    const b1 = maximize("b1"), b2 = maximize("b2");
    // In "A", two regular windows share the last desktop. Nothing is to the
    // right of it, but the desktop before it is free in "A".
    ws.setActivity("A");
    ws.currentDesktop = ws.desktops[2];
    const x = h.addWindow("x"), w = h.addWindow("w");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 3);
    assert.equal(pos(w), 2);
    assert.equal(pos(x), 3);
});

for (const reason of ["companion window", "window on all activities", "empty desktop of the user"])
{
    test(`a desktop is inserted if the windows that follow cannot move on: ${reason}`, () => {
        const { h, ws, home, pos, maximize } = setupRows();
        const a1 = maximize("a1");
        const d2 = a1.desktops[0];
        if (reason === "companion window")
        {
            ws.currentDesktop = d2;
            h.addWindow("companion", false, "a1");
        }
        if (reason === "window on all activities") a1.setActivities();
        if (reason === "empty desktop of the user")
        {
            a1.close();
            ws.createDesktop(1, "Mine");
        }
        h.flush();
        const follower = ws.desktops[1];
        const a2 = maximize("a2");
        assert.equal(ws.desktops.length, 3);
        assert.equal(pos(a2), 2);
        assert.equal(ws.desktops[2], follower, "What followed is pushed on with its desktop");
    });
}

test("nothing moves if the new last desktop cannot be created", () => {
    const { h, ws, home, pos, maximize } = setupRows({ desktopLimit: 3 });
    const a1 = maximize("a1"), a2 = maximize("a2");
    assert.deepEqual([pos(a2), pos(a1)], [2, 3]);
    const a3 = maximize("a3");
    assert.deepEqual([pos(a2), pos(a1)], [2, 3]);
    assert.deepEqual(a3.desktops, [home]);
    assert.equal(ws.desktops.length, 3);
});

test("the first desktop is not shared", () => {
    const { h, ws, d1, d2, a } = setupOccupied();
    const b = h.addWindow("b");
    h.addWindow("regular");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(b.desktops, [d2]);
    // "a" joins "B", where d2 is taken and d1 only holds a window of "A".
    ws.windowList().filter(w => w.internalId === "regular").forEach(w => w.close());
    a.setActivities("B");
    h.flush();
    assert.notEqual(a.desktops[0], d1);
    assert.notEqual(a.desktops[0], d2);
    b.setMaximize(false, false);
    h.flush();
    assert.deepEqual(b.desktops, [d1]);
});

test("the owner leaving while a window moves to the shared desktop does not remove it", () => {
    const { h, ws, d1, d2, a } = setupOccupied();
    h.addWindow("regular");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    a.close();
    h.flush();
    assert.deepEqual(ws.desktops, [d1, d2]);
    assert.deepEqual(b.desktops, [d2]);
    b.setMaximize(false, false);
    h.flush();
    assert.deepEqual(ws.desktops, [d1], "The last user removes it");
    assert.deepEqual(b.desktops, [d1]);
});

test("a created desktop that stays for another activity gets a regular name", () => {
    const { h, ws, d1, d2, a } = setupOccupied();
    const b = h.addWindow("b");
    b.desktops = [d2];
    ws.setActivity("A");
    ws.currentDesktop = d2;
    a.setMaximize(false, false);
    h.flush();
    assert.deepEqual(ws.desktops, [d1, d2]);
    assert.equal(d2.name, "Desktop 2");
});

for (const leaves of ["close", "maximize"])
{
    test(`a created desktop that another activity kept is removed once nobody uses it: ${leaves}`, () => {
        const { h, ws, home, own, a } = setupActivities();
        ws.setActivity("B");
        const b = h.addWindow("b");
        assert.deepEqual(b.desktops, [own]);
        a.close();
        h.flush();
        assert.deepEqual(ws.desktops, [home, own], "The regular window of the other activity keeps it");
        if (leaves === "close")
        {
            b.close();
            h.flush();
            assert.deepEqual(ws.desktops, [home]);
            return;
        }
        // Alone on a desktop no other activity uses, the window gets a new one.
        b.setMaximize(true, true);
        h.flush();
        assert.equal(ws.desktops.length, 2);
        assert.ok(!ws.desktops.includes(own));
        b.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home]);
    });
}

test("a created desktop that became the first one is kept", () => {
    const { h, ws, home, own, a } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    ws.removeDesktop(home);
    ws.createDesktop(1, "D2");
    a.close();
    b.close();
    h.flush();
    assert.equal(ws.desktops[0], own);
    assert.equal(ws.desktops.length, 2);
});

for (const action of ["restore", "maximize"])
{
    test(`a window of another activity does not switch desktops: ${action}`, () => {
        const { h, ws, home, a } = setupActivities();
        ws.createDesktop(2, "D3");
        const d3 = ws.desktops[2];
        ws.setActivity("B");
        ws.currentDesktop = home;
        h.addWindow("regular");
        const b = h.addWindow("b");
        ws.currentDesktop = d3;
        if (action === "restore") a.setMaximize(false, false);
        else { ws.setActivity("A"); b.setMaximize(true, true); }
        h.flush();
        assert.equal(ws.currentDesktop, d3);
    });
}

test("closing a window of another activity does not switch desktops", () => {
    const { h, ws, own, a } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    a.close();
    h.flush();
    assert.equal(ws.currentDesktop, own);
    assert.deepEqual(b.desktops, [own]);
});

test("the same class in another activity does not open the dedicated desktop", () => {
    const { h, ws, own } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(b.desktops, [own]);
    const w = h.addWindow("a2", false, "a");
    h.flush();
    assert.notEqual(w.desktops[0], own);
});

for (const joins of ["B", "all"])
{
    test(`a window joining an activity gets its own desktop if its desktop is taken there: ${joins}`, () => {
        const { h, ws, home, own, a } = setupActivities();
        ws.setActivity("B");
        const b = h.addWindow("b");
        b.setMaximize(true, true);
        h.flush();
        ws.setActivity("A");
        if (joins === "all") a.setActivities();
        else a.setActivities("B");
        h.flush();
        assert.equal(a.desktops[0].name, "a");
        ws.setActivity("B");
        assert.deepEqual(b.desktops, [own]);
        assert.ok(a.desktops[0] !== own && a.desktops[0] !== home);
        assert.equal(ws.desktops.length, 3);
        assert.equal(own.name, "b");
    });
}

test("a window joining an activity keeps a desktop that is free there", () => {
    const { h, ws, home, own, a } = setupActivities();
    a.setActivities("B");
    h.flush();
    assert.deepEqual(a.desktops, [own]);
    assert.deepEqual(ws.desktops, [home, own]);
});

test("a window on all activities keeps a desktop from being reused", () => {
    const { h, ws, home, a } = setupActivities();
    a.setActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    h.flush();
    assert.deepEqual(b.desktops, [home]);
});

test("removing a desktop shared by two activities restores both windows", () => {
    const { h, ws, home, own, a } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(b.desktops, [own]);
    ws.removeDesktop(own);
    h.flush();
    assert.deepEqual([a.desktops, b.desktops], [[home], [home]]);
    assert.deepEqual([a.maximizeMode, b.maximizeMode], [0, 0]);
    assert.equal(ws.currentDesktop, home);
});

for (const start of ["first desktop", "desktop of another activity", "unused desktop", "no shared desktop"])
{
    test(`only desktops of other activities are reused: ${start}`, () => {
        const { h, ws, d1, d2 } = setupOccupied();
        if (start === "no shared desktop")
            ws.windowList().filter(w => w.internalId === "a").forEach(w => w.close());
        h.flush();
        if (start === "unused desktop") ws.createDesktop(ws.desktops.length, "Empty");
        const from = start === "desktop of another activity" ? d2
                   : start === "unused desktop" ? ws.desktops.at(-1) : d1;
        ws.currentDesktop = from;
        const before = Array.from(ws.desktops);
        const b = h.addWindow("b");
        assert.deepEqual(b.desktops, [from], "Alone there in this activity");
        b.setMaximize(true, true);
        if (start === "desktop of another activity")
            assert.deepEqual(b.desktops, [d2], "It stays without being moved");
        h.flush();
        if (start === "no shared desktop")
        {
            assert.equal(ws.desktops.length, before.length + 1);
            assert.notEqual(b.desktops[0], from);
        }
        else
        {
            assert.deepEqual(ws.desktops, before);
            assert.deepEqual(b.desktops, [d2]);
        }
    });
}

test("without reuseOtherActivityDesktops activities make no difference", () => {
    const { h, ws, a } = setupActivities({ reuseOtherActivityDesktops: false });
    const dedicated = a.desktops[0];
    ws.setActivity("B");
    const b = h.addWindow("b");
    assert.notEqual(b.desktops[0], dedicated, "The dedicated desktop is exclusive in every activity");
    b.desktops = [dedicated];
    a.setMaximize(false, false);
    h.flush();
    assert.ok(!ws.desktops.includes(dedicated));
});

test("the panel follows the dedicated desktops of the current activity", () => {
    const { h, ws } = setupActivities({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    assert.equal(mode(), "dodgewindows");
    ws.setActivity("B");
    assert.equal(mode(), "none");
});

test("a desktop that two activities share is named after the window of the current one", () => {
    const { h, ws, own, a } = setupActivities();
    ws.setActivity("B");
    assert.equal(own.name, "a", "A desktop of one activity keeps its name in the others");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.equal(own.name, "b");
    a.caption = "a2";
    a.captionChanged.emit();
    assert.equal(own.name, "b", "A window of another activity does not rename it");
    ws.setActivity("A");
    assert.equal(own.name, "a2");
    b.caption = "b2";
    b.captionChanged.emit();
    assert.equal(own.name, "a2");
    ws.setActivity("B");
    assert.equal(own.name, "b2");
});

test("a shared desktop is named after the window that is left", () => {
    const { h, ws, home, own, a } = setupActivities();
    ws.setActivity("B");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.equal(own.name, "b");
    b.setMaximize(false, false);
    h.flush();
    assert.deepEqual(ws.desktops, [home, own]);
    assert.equal(own.name, "a");
});

test("a kept desktop gets the default name in the user's language", () => {
    const { h, ws, home, own, a } = setupActivities();
    home.name = "Arbeitsfläche 1";
    ws.setActivity("B");
    h.addWindow("b");
    a.close();
    assert.deepEqual(ws.desktops, [home, own]);
    assert.equal(own.name, "Arbeitsfläche 2");
});

test("the panel follows a dedicated window that changes its activity", () => {
    const { h, a } = setupActivities({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    a.setActivities("B");
    h.flush();
    assert.equal(mode(), "none");
    a.setActivities("A");
    h.flush();
    assert.equal(mode(), "dodgewindows");
});

test("the panel is updated when a desktop is kept as a regular one", () => {
    const { h, ws, home, own, a } = setupActivities({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    ws.setActivity("B");
    h.addWindow("b");
    assert.equal(mode(), "none");
    // Restored in the background, the desktop stays for the other activity.
    a.setMaximize(false, false);
    h.flush();
    assert.equal(ws.currentDesktop, own);
    assert.equal(mode(), "none");
});

test("the panel is updated when the closed window's desktop is kept and stays current", () => {
    const { h, ws, home, own, a } = setupActivities({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    ws.setActivity("B");
    h.addWindow("b");
    ws.setActivity("A");
    ws.removeDesktop(home);
    assert.equal(mode(), "dodgewindows");
    a.close();
    h.flush();
    assert.deepEqual(ws.desktops, [own]);
    assert.equal(mode(), "none");
});

test("closing the window on the only desktop gives it back its name", () => {
    const { ws, home, own, a } = setupActivities();
    ws.removeDesktop(home);
    a.close();
    assert.deepEqual(ws.desktops, [own]);
    assert.equal(own.name, "Desktop 1");
});

// The script starts with "app" on a second desktop that is named after it, as
// after a reload.
function setupStarted(prepare, config = {})
{
    const s = {};
    s.h = setup(700, false, { ...config, before(ws, addWindow) {
        s.home = ws.currentDesktop;
        ws.createDesktop(1, "app");
        s.d2 = ws.desktops[1];
        ws.currentDesktop = s.d2;
        s.w = addWindow("app");
        prepare(s, ws, addWindow);
    } });
    s.ws = s.h.workspace;
    return s;
}

test("a maximized window alone on a desktop keeps it as dedicated desktop when the script starts", () => {
    const { h, ws, home, d2, w } = setupStarted(s => s.w.setMaximize(true, true));
    const intruder = h.addWindow("intruder");
    h.flush();
    assert.deepEqual(intruder.desktops, [home], "The desktop is exclusive");
    ws.currentDesktop = d2;
    w.fullScreenChanged.emit();
    h.flush();
    assert.deepEqual(w.desktops, [d2], "The window still counts as maximized");
    w.setMaximize(false, false);
    h.flush();
    assert.deepEqual(ws.desktops, [home]);
    assert.deepEqual(w.desktops, [home]);
});

test("a fullscreen window alone on a desktop keeps it when the script starts", () => {
    const { h, ws, home, w } = setupStarted(s => { s.w.fullScreen = true; });
    w.fullScreen = false;
    h.flush();
    assert.deepEqual(ws.desktops, [home]);
});

for (const exclusive of [true, false])
{
    test(`a regular window that may share the desktop does not keep it from being taken at start: exclusiveDesktops=${exclusive}`, () => {
        const { h, ws, home, d2, w } = setupStarted((s, ws, addWindow) => {
            s.w.setMaximize(true, true);
            // With exclusive desktops, only windows of the same app open there.
            s.companion = addWindow("companion", false, exclusive ? "app" : "other");
        }, { exclusiveDesktops: exclusive });
        ws.currentDesktop = d2;
        w.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home], "It was the dedicated desktop and is removed");
        assert.deepEqual(w.desktops, [home]);
    });
}

for (const reason of ["first desktop", "own name", "not alone", "two maximized windows", "not maximized", "minimized", "several monitors"])
{
    test(`a desktop is not taken when the script starts: ${reason}`, () => {
        const { h, ws, home, d2, w } = setupStarted((s, ws, addWindow) => {
            if (reason === "first desktop")
            {
                s.w.desktops = [s.home];
                s.home.name = "app";
            }
            // A desktop the user set up, with a single maximized window on it.
            if (reason === "own name") s.d2.name = "Mail";
            if (reason === "not alone") addWindow("other");
            if (reason === "two maximized windows") addWindow("second", false, "app").setMaximize(true, true);
            if (reason !== "not maximized") s.w.setMaximize(true, true);
            if (reason === "minimized") s.w.minimized = true;
            if (reason === "several monitors") ws.screens.push({});
        }, { enableIfOnlyOne: reason === "several monitors" });
        assert.equal(d2.name, reason === "own name" ? "Mail" : "app");
        ws.currentDesktop = w.desktops[0];
        const later = h.addWindow("later");
        h.flush();
        assert.deepEqual(later.desktops, w.desktops, "The desktop is a regular one");
        assert.deepEqual(ws.desktops, [home, d2]);
    });
}

for (const perActivity of [true, false])
{
    test(`windows of other activities on the desktop when the script starts: reuseOtherActivityDesktops=${perActivity}`, () => {
        const { h, ws, home, d2, w } = setupStarted((s, ws, addWindow) => {
            s.w.setMaximize(true, true);
            s.other = addWindow("other");
            s.other.activities = ["B"];
            s.other.setMaximize(true, true);
            // A shared desktop carries the title of one of its windows.
            s.d2.name = "other";
        }, { activity: "A", reuseOtherActivityDesktops: perActivity });
        w.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home, d2]);
        assert.equal(d2.name, "other");
        assert.deepEqual(w.desktops, [perActivity ? home : d2], perActivity
            ? "Both windows had it as their dedicated desktop, and the other activity keeps it"
            : "It is a regular desktop that holds two windows");
    });
}

function startDrag(w)
{
    w.move = true;
    w.interactiveMoveResizeStarted.emit();
    w.setMaximize(false, false);
}

function finishDrag(w, maximizeFirst)
{
    w.move = false;
    if (maximizeFirst) w.setMaximize(true, true);
    w.interactiveMoveResizeFinished.emit();
    if (!maximizeFirst) w.setMaximize(true, true);
}

for (const option of [true, false])
{
    test(`a drop on the first desktop does not take it while another activity uses it: reuseOtherActivityDesktops=${option}`, () => {
        const h = setup(700, false, { reuseOtherActivityDesktops: option, activity: "A" }), ws = h.workspace, d1 = ws.currentDesktop;
        const other = h.addWindow("other");
        ws.setActivity("B");
        const regular = h.addWindow("regular"), w = h.addWindow("b");
        w.setMaximize(true, true);
        h.flush();
        regular.close();
        startDrag(w);
        ws.currentDesktop = d1;
        w.desktops = [d1];
        finishDrag(w, false);
        h.flush();
        assert.equal(ws.desktops[0], d1);
        assert.equal(d1.name, "User desktop");
        assert.deepEqual(other.desktops, [d1]);
        assert.equal(ws.desktops.length, 2);
        assert.notEqual(w.desktops[0], d1);
    });
}

for (const occupied of [false, true])
for (const maximizeFirst of [false, true])
{
    test(`drop from dedicated desktop: occupied=${occupied}, maximize first=${maximizeFirst}`, () => {
        const h = setup(), ws = h.workspace, target = ws.currentDesktop;
        if (occupied) h.addWindow("other");
        const w = h.addWindow("app");
        w.setMaximize(true, true);
        h.flush();
        const source = ws.currentDesktop;
        startDrag(w);
        assert.ok(ws.desktops.includes(source));
        ws.currentDesktop = target;
        w.desktops = [target];
        finishDrag(w, maximizeFirst);
        h.flush();
        assert.ok(!ws.desktops.includes(source));
        assert.equal(w.maximizeMode, 3);
        assert.equal(w.desktops[0] === target, !occupied);
        assert.equal(ws.desktops.length, occupied ? 2 : 1);
    });
}

for (const maximizeFirst of [false, true])
{
    test(`D2 to occupied D4 creates a new desktop and removes D2 (maximize first=${maximizeFirst})`, () => {
        const h = setup(700, false, { closeEmptyAfterDrag: true }), ws = h.workspace;
        for (let i = 1; i < 4; ++i) ws.createDesktop(i, `D${i + 1}`);
        const [d1, d2, d3, d4] = ws.desktops;
        const windows = ws.desktops.map((d, i) => {
            ws.currentDesktop = d;
            return h.addWindow(`app${i}`);
        });
        const w = windows[1];
        ws.currentDesktop = d2;
        startDrag(w);
        ws.currentDesktop = d4;
        w.desktops = [d4];
        finishDrag(w, maximizeFirst);
        h.flush();
        assert.ok(![d1, d2, d3, d4].includes(w.desktops[0]));
        assert.deepEqual(ws.desktops, [d1, d3, d4, w.desktops[0]]);
        assert.deepEqual(windows[3].desktops, [d4]);
        assert.equal(ws.currentDesktop, w.desktops[0]);
    });
}

for (const reason of ['incoming restore', 'minimized window', 'option disabled'])
{
    test(`vacated regular desktop survives: ${reason}`, () => {
        const h = setup(700, false, { closeEmptyAfterDrag: reason !== 'option disabled' }), ws = h.workspace;
        const target = ws.currentDesktop;
        ws.createDesktop(1, 'source');
        const source = ws.desktops[1];
        ws.currentDesktop = source;
        const w = h.addWindow('dragged');
        const other = reason !== 'option disabled' && h.addWindow('background');
        if (reason === 'incoming restore') { other.setMaximize(true, true); h.flush(); }
        if (reason === 'minimized window') other.minimized = true;
        ws.currentDesktop = source;
        startDrag(w);
        ws.currentDesktop = target;
        w.desktops = [target];
        w.move = false;
        w.interactiveMoveResizeFinished.emit();
        if (reason === 'incoming restore') {
            ws.currentDesktop = other.desktops[0];
            other.setMaximize(false, false);
            assert.equal(ws.currentDesktop, source);
            assert.equal(other.onAllDesktops, true);
            ws.currentDesktop = target;
        }
        h.flush();
        assert.deepEqual(ws.desktops, [target, source]);
        assert.deepEqual(w.desktops, [target]);
        if (other) assert.deepEqual(other.desktops, [source]);
    });
}

function dragToDesktop(h, w, desktop, maximizeFirst)
{
    startDrag(w);
    h.workspace.currentDesktop = desktop;
    w.desktops = [desktop];
    if (maximizeFirst === undefined)
    {
        w.move = false;
        w.interactiveMoveResizeFinished.emit();
    }
    else finishDrag(w, maximizeFirst);
    h.flush();
}

test("dragging a regular window does not change how it maximizes later", () => {
    const h = setup(), ws = h.workspace;
    ws.createDesktop(1, "D2");
    const d2 = ws.desktops[1], w = h.addWindow("app");
    dragToDesktop(h, w, d2);
    assert.deepEqual(w.desktops, [d2]);
    w.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 3, "A later maximize still gets a dedicated desktop");
    assert.notEqual(w.desktops[0], d2);
});

test("a maximized window dropped unmaximized gets a dedicated desktop when maximized later", () => {
    const h = setup(), ws = h.workspace, regular = ws.currentDesktop, w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    dragToDesktop(h, w, regular);
    assert.deepEqual(ws.desktops, [regular]);
    w.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 2);
    assert.notEqual(w.desktops[0], regular);
});

for (const maximizeFirst of [false, true])
{
    test(`an empty drop target becomes the dedicated desktop (maximize first=${maximizeFirst})`, () => {
        const h = setup(), ws = h.workspace, home = ws.currentDesktop;
        h.addWindow("other");
        const w = h.addWindow("app");
        w.setMaximize(true, true);
        h.flush();
        const dedicated = ws.currentDesktop;
        ws.createDesktop(2, "empty");
        const empty = ws.desktops[2];
        dragToDesktop(h, w, empty, maximizeFirst);
        assert.deepEqual(ws.desktops, [home, empty], "The old dedicated desktop is removed, no new one is created");
        assert.ok(!ws.desktops.includes(dedicated));
        assert.deepEqual(w.desktops, [empty]);
        assert.equal(empty.name, "app", "The adopted desktop is named like a dedicated one");
        const intruder = h.addWindow("intruder");
        h.flush();
        assert.deepEqual(intruder.desktops, [home], "The adopted desktop is exclusive");
        ws.currentDesktop = empty;
        w.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home], "Restoring removes the adopted desktop");
        assert.deepEqual(w.desktops, [home]);
    });
}

test("a drop target holding a minimized window is not adopted", () => {
    const h = setup(), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("other");
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    ws.createDesktop(2, "target");
    const target = ws.desktops[2];
    ws.currentDesktop = target;
    const hidden = h.addWindow("hidden");
    hidden.minimized = true;
    ws.currentDesktop = w.desktops[0];
    dragToDesktop(h, w, target, false);
    assert.equal(ws.desktops.length, 3);
    assert.ok(![home, target].includes(w.desktops[0]), "The window gets a new dedicated desktop");
    assert.deepEqual(hidden.desktops, [target]);
});

test("cancelled drag preserves the original dedicated desktop", () => {
    const h = setup(), ws = h.workspace, regular = ws.currentDesktop, w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    const dedicated = ws.currentDesktop;
    startDrag(w);
    ws.currentDesktop = regular;
    w.desktops = [regular];
    ws.currentDesktop = dedicated;
    w.desktops = [dedicated];
    finishDrag(w, false);
    h.flush();
    assert.deepEqual(ws.desktops, [regular, dedicated]);
    assert.deepEqual(w.desktops, [dedicated]);
});

for (const delay of [0, 700])
{
    test(`skipTaskbar windows stay on the current dedicated desktop without being managed (${delay} ms)`, () => {
        const h = setup(delay), owner = h.addWindow("owner");
        owner.setMaximize(true, true);
        h.flush();
        const dedicated = h.workspace.currentDesktop;
        const overlay = h.addWindow("overlay", true);
        h.workspace.windowActivated.emit(overlay);
        overlay.setMaximize(true, true);
        overlay.fullScreen = true;
        h.flush();
        assert.equal(h.workspace.currentDesktop, dedicated);
        assert.equal(overlay.desktops[0], dedicated);
        assert.equal(owner.desktops[0], dedicated);
        assert.equal(h.workspace.desktops.length, 2);
        overlay.close();
        assert.equal(h.workspace.desktops.length, 2);
    });

    test(`manual removal unmaximizes its window and permits later maximize (${delay} ms)`, () => {
        const h = setup(delay), w = h.addWindow("first");
        w.setMaximize(true, true);
        h.flush();
        h.workspace.removeDesktop(h.workspace.currentDesktop);
        assert.equal(h.workspace.desktops.length, 1);
        w.captionChanged.emit();
        assert.equal(w.maximizeMode, 0, "Removing the desktop must unmaximize its window");
        w.setMaximize(true, true);
        h.flush();
        assert.equal(h.workspace.desktops.length, 2);
        assert.equal(w.desktops[0], h.workspace.currentDesktop);
        w.close();
        assert.equal(h.workspace.desktops.length, 1);
    });
}

test("desktop creation failure never restores onto another app's desktop", () => {
    const config = {};
    const h = setup(0, false, config), first = h.addWindow("first"), second = h.addWindow("second");
    const regular = h.workspace.currentDesktop;
    first.setMaximize(true, true);
    const dedicated = h.workspace.currentDesktop;
    second.setMaximize(true, true);
    const other = h.workspace.currentDesktop;
    h.workspace.removeDesktop(regular);
    config.desktopLimit = h.workspace.desktops.length;
    h.workspace.currentDesktop = dedicated;
    assert.throws(() => first.setMaximize(false, false), /Cannot create an unmanaged desktop/);
    assert.equal(first.desktops[0], dedicated);
    assert.equal(h.workspace.currentDesktop, dedicated);
    assert.equal(second.desktops[0], other);
    assert.equal(second.maximizeMode, 3);
    first.close();
    assert.equal(h.workspace.desktops.length, 2, "Closing the source frees capacity for a regular desktop");
    assert.notEqual(h.workspace.currentDesktop, other);
    assert.equal(second.maximizeMode, 3);
});

for (const moveToLast of [false, true])
{
    test(`a window stays put when its dedicated desktop cannot be created (moveToLast=${moveToLast})`, () => {
        const config = { moveToLast };
        const h = setup(0, false, config), w = h.addWindow("app");
        const regular = h.workspace.currentDesktop;
        h.workspace.createDesktop(1, "Another user desktop");
        const other = h.workspace.desktops[1];
        config.desktopLimit = h.workspace.desktops.length;
        w.setMaximize(true, true);
        assert.equal(w.desktops[0], regular, "The window must not move onto an existing desktop");
        assert.equal(h.workspace.currentDesktop, regular);
        w.setMaximize(false, false);
        assert.deepEqual(h.workspace.desktops, [regular, other], "User desktops must survive the restore");
        delete config.desktopLimit;
        w.setMaximize(true, true);
        assert.equal(h.workspace.desktops.length, 3, "Management resumes once a desktop can be created");
        assert.equal(w.desktops[0], h.workspace.currentDesktop);
        w.close();
        assert.deepEqual(h.workspace.desktops, [regular, other]);
    });
}

test("manual removal during animation finishes on a surviving desktop", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(w.maximizeMode, 0);
    assert.equal(w.onAllDesktops, false);
    assert.equal(w.desktops[0], h.workspace.currentDesktop);
    assert.equal(h.workspace.desktops.length, 1);
});

test("an old move cannot override a replacement created before its timer fires", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    w.setMaximize(true, true);
    const replacement = h.workspace.currentDesktop;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], replacement);
});

test("removal during restore does not remove the same desktop twice", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    const dedicated = h.workspace.currentDesktop;
    w.setMaximize(false, false);
    h.workspace.removeDesktop(dedicated);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("closing during animation leaves no callback touching the closed window", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    w.close();
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("normal maximize and restore still clean up", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    w.setMaximize(false, false);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
    assert.equal(w.desktops[0], h.workspace.currentDesktop);
});

test("superseding a restore still cleans up its old dedicated desktop", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    w.setMaximize(false, false);
    w.setMaximize(true, true);
    const replacement = h.workspace.currentDesktop;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], replacement);
});

test("removing one managed desktop leaves other managed windows working", () => {
    const h = setup(), first = h.addWindow("first");
    first.setMaximize(true, true);
    h.flush();
    const removed = h.workspace.currentDesktop;
    const second = h.addWindow("second");
    second.setMaximize(true, true);
    h.flush();
    const remaining = h.workspace.currentDesktop;
    h.workspace.removeDesktop(removed);
    first.captionChanged.emit();
    second.captionChanged.emit();
    assert.equal(first.maximizeMode, 0);
    assert.equal(second.maximizeMode, 3);
    assert.equal(second.desktops[0], remaining);
    assert.equal(first.desktops[0], h.workspace.desktops[0], "Restored windows belong on a regular desktop");
    assert.notEqual(first.desktops[0], remaining, "The other app's dedicated desktop must remain exclusive");
    second.setMaximize(false, false);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("deleting the last managed desktop restores onto a regular desktop, not its managed neighbor", () => {
    const h = setup(), first = h.addWindow("first");
    const regular = h.workspace.currentDesktop;
    first.setMaximize(true, true);
    h.flush();
    const firstDesktop = h.workspace.currentDesktop;
    const second = h.addWindow("second");
    second.setMaximize(true, true);
    h.flush();
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(second.maximizeMode, 0);
    assert.equal(second.desktops[0], regular);
    assert.equal(h.workspace.currentDesktop, regular);
    assert.equal(first.maximizeMode, 3);
    assert.equal(first.desktops[0], firstDesktop);
    assert.equal(h.workspace.desktops.length, 2);
});

test("fullscreen management resumes after manual desktop removal", () => {
    const h = setup(), w = h.addWindow("first");
    w.fullScreen = true;
    h.flush();
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    assert.equal(w.fullScreen, false);
    w.fullScreen = true;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    w.close();
    assert.equal(h.workspace.desktops.length, 1);
});

test("removing a fullscreen maximized desktop does not recreate it during restoration", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    w.fullScreen = true;
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(w.fullScreen, false);
    assert.equal(w.maximizeMode, 0);
    assert.equal(h.workspace.desktops.length, 1);
});

test("Wayland fullscreen restoration waits for the client without recreating a desktop", () => {
    const h = setup(700, true), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    w.fullScreen = true;
    h.flush();
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    assert.equal(w.fullScreen, true, "Fullscreen is still reported until the client commits");
    assert.equal(h.workspace.desktops.length, 1);
    h.flush();
    assert.equal(w.fullScreen, false);
    assert.equal(w.maximizeMode, 0);
    assert.equal(h.workspace.desktops.length, 1);
});

test("a cancelled animation cannot move the restored window after the user switches desktops", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    assert.equal(w.onAllDesktops, false);
    const survivor = w.desktops[0];
    h.workspace.createDesktop(1, "Another desktop");
    h.workspace.currentDesktop = h.workspace.desktops[1];
    h.flush();
    assert.equal(w.desktops[0], survivor);
    assert.equal(w.maximizeMode, 0);
});

for (const delay of [0, 700])
{
    test(`background removal preserves the active managed desktop (${delay} ms)`, () => {
        const h = setup(delay), first = h.addWindow("first");
        const regular = h.workspace.currentDesktop;
        first.setMaximize(true, true);
        h.flush();
        const removed = h.workspace.currentDesktop;
        const second = h.addWindow("second");
        second.setMaximize(true, true);
        h.flush();
        const active = h.workspace.currentDesktop;
        h.workspace.removeDesktop(removed);
        h.flush();
        assert.equal(h.workspace.currentDesktop, active);
        assert.equal(first.maximizeMode, 0);
        assert.equal(first.desktops[0], regular);
        assert.equal(second.maximizeMode, 3);
        assert.equal(second.desktops[0], active);
    });

    for (const useAbsoluteEnds of [false, true])
    {
        test(`removal creates a regular desktop when all survivors are managed (${delay} ms, absolute=${useAbsoluteEnds})`, () => {
            const h = setup(delay, false, { useAbsoluteEnds });
            const regular = h.workspace.currentDesktop;
            const first = h.addWindow("first"), second = h.addWindow("second");
            first.setMaximize(true, true);
            h.flush();
            const active = h.workspace.currentDesktop;
            second.setMaximize(true, true);
            h.flush();
            const removed = h.workspace.currentDesktop;
            h.workspace.removeDesktop(regular);
            h.workspace.currentDesktop = active;
            h.workspace.removeDesktop(removed);
            h.flush();
            assert.equal(h.workspace.currentDesktop, active);
            assert.equal(second.maximizeMode, 0);
            assert.notEqual(second.desktops[0], active);
            assert.equal(h.workspace.desktops.length, 2);
            assert.equal(first.maximizeMode, 3);
            assert.equal(first.desktops[0], active);
        });

        test(`normal restore creates a regular desktop rather than reusing its source (${delay} ms, absolute=${useAbsoluteEnds})`, () => {
            const h = setup(delay, false, { useAbsoluteEnds });
            const regular = h.workspace.currentDesktop;
            const first = h.addWindow("first"), second = h.addWindow("second");
            first.setMaximize(true, true);
            h.flush();
            const dedicated = h.workspace.currentDesktop;
            second.setMaximize(true, true);
            h.flush();
            const other = h.workspace.currentDesktop;
            h.workspace.removeDesktop(regular);
            h.workspace.currentDesktop = dedicated;
            first.setMaximize(false, false);
            h.flush();
            assert.equal(first.maximizeMode, 0);
            assert.notEqual(first.desktops[0], other);
            assert.equal(first.desktops[0], h.workspace.currentDesktop);
            assert.equal(second.desktops[0], other);
            assert.equal(second.maximizeMode, 3);
            assert.equal(h.workspace.desktops.length, 2);
        });
    }

    test(`panel updates stay locked during another window's maximize (${delay} ms)`, () => {
        const h = setup(delay, false, { enablePanelVisibility: true });
        const first = h.addWindow("first"), second = h.addWindow("second");
        first.setMaximize(true, true);
        const removed = h.workspace.currentDesktop;
        second.setMaximize(true, true);
        const active = h.workspace.currentDesktop;
        h.workspace.removeDesktop(removed);
        const calls = h.panelCalls.length;
        if (delay) {
            assert.equal(h.locked, true);
            h.step(); // Cancelled first animation must not unlock the second.
            assert.equal(h.locked, true);
            assert.equal(h.panelCalls.length, calls);
        }
        h.flush();
        assert.equal(h.locked, false);
        assert.equal(h.workspace.currentDesktop, active);
        assert.equal(second.desktops[0], active);
        assert.match(h.panelCalls.at(-1).at(-1), /dodgewindows/);
    });
}

for (const noRegularDesktop of [false, true])
{
    test(`a deleted restore destination resolves a regular desktop (create=${noRegularDesktop})`, () => {
        const h = setup(), first = h.addWindow("first"), second = h.addWindow("second");
        const regular = h.workspace.currentDesktop;
        first.setMaximize(true, true);
        h.flush();
        const dedicated = h.workspace.currentDesktop;
        second.setMaximize(true, true);
        h.flush();
        const other = h.workspace.currentDesktop;
        h.workspace.currentDesktop = dedicated;
        first.setMaximize(false, false);
        if (!noRegularDesktop) h.workspace.createDesktop(h.workspace.desktops.length, "Spare regular");
        h.workspace.removeDesktop(regular);
        h.workspace.currentDesktop = other;
        h.flush();
        assert.equal(h.workspace.currentDesktop, other, "A late restore must not steal focus");
        assert.notEqual(first.desktops[0], other);
        assert.equal(first.desktops.length, 1);
        assert.equal(second.desktops[0], other);
        assert.equal(second.maximizeMode, 3);
        assert.equal(h.workspace.desktops.length, 2);
    });
}

test("a restore starting during another maximize does not release its panel lock", () => {
    const h = setup(700, false, { enablePanelVisibility: true });
    const first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    h.flush();
    second.setMaximize(true, true);
    const calls = h.panelCalls.length;
    first.setMaximize(false, false);
    assert.equal(h.locked, true);
    assert.equal(h.panelCalls.length, calls);
    h.flush();
    assert.equal(h.locked, false);
});

test("an earlier animation finishing cannot release a newer animation's panel lock", () => {
    const h = setup(700, false, { enablePanelVisibility: true });
    const first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    second.setMaximize(true, true);
    const calls = h.panelCalls.length;
    h.step();
    assert.equal(h.locked, true);
    assert.equal(h.panelCalls.length, calls);
    h.flush();
    assert.equal(h.locked, false);
});

test("concurrent restores cannot select each other's retiring desktops as replacements", () => {
    const h = setup();
    const first = h.addWindow("first"), second = h.addWindow("second"), third = h.addWindow("third");
    const regular = h.workspace.currentDesktop;
    first.setMaximize(true, true);
    h.flush();
    const firstDesktop = h.workspace.currentDesktop;
    second.setMaximize(true, true);
    h.flush();
    const secondDesktop = h.workspace.currentDesktop;
    third.setMaximize(true, true);
    h.flush();
    const active = h.workspace.currentDesktop;
    h.workspace.currentDesktop = firstDesktop;
    first.setMaximize(false, false);
    h.workspace.currentDesktop = secondDesktop;
    second.setMaximize(false, false);
    h.workspace.removeDesktop(regular);
    h.workspace.currentDesktop = active;
    h.flush();
    assert.equal(h.workspace.currentDesktop, active);
    assert.equal(first.desktops[0], second.desktops[0]);
    assert.notEqual(first.desktops[0], active);
    assert.equal(third.maximizeMode, 3);
    assert.equal(third.desktops[0], active);
    assert.equal(h.workspace.desktops.length, 2);
});

test("nested desktop creation during removal must not restore an unrelated app", () => {
    const h = setup(), first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    h.flush();
    first.maximizedAboutToChange.connect(mode => {
        if (mode === 0) second.setMaximize(true, true);
    });
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(first.maximizeMode, 0);
    assert.equal(second.maximizeMode, 3);
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(second.desktops[0], h.workspace.desktops[1]);
});

test("closing one animated window leaves the other window's panel lock intact", () => {
    const h = setup(700, false, { enablePanelVisibility: true });
    const first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    second.setMaximize(true, true);
    first.close();
    const calls = h.panelCalls.length;
    h.step();
    assert.equal(h.locked, true);
    assert.equal(h.panelCalls.length, calls);
    h.flush();
    assert.equal(h.locked, false);
});

for (const delay of [0, 700])
{
    test(`closing the active managed window with no regular desktop keeps its neighbor exclusive (${delay} ms)`, () => {
        const h = setup(delay), first = h.addWindow("first"), second = h.addWindow("second");
        const regular = h.workspace.currentDesktop;
        first.setMaximize(true, true);
        h.flush();
        const other = h.workspace.currentDesktop;
        second.setMaximize(true, true);
        h.flush();
        h.workspace.removeDesktop(regular);
        second.close();
        h.flush();
        assert.equal(first.maximizeMode, 3);
        assert.equal(first.desktops[0], other);
        assert.notEqual(h.workspace.currentDesktop, other);
        assert.equal(h.workspace.desktops.length, 2);
    });
}

for (const delay of [0, 700])
{
    for (const keepRegular of [false, true])
    {
        for (const activeRemoved of [false, true])
        {
            test(`batch removal preserves the active owner through nested desktop creation (${delay} ms, regular=${keepRegular}, activeRemoved=${activeRemoved})`, () => {
                const h = setup(delay, false, { enablePanelVisibility: true });
                const regular = h.workspace.currentDesktop;
                const survivor = h.addWindow("survivor");
                const first = h.addWindow("first"), last = h.addWindow("last");
                survivor.setMaximize(true, true);
                h.flush();
                const survivorDesktop = h.workspace.currentDesktop;
                first.setMaximize(true, true);
                h.flush();
                last.setMaximize(true, true);
                h.flush();
                if (!keepRegular) h.workspace.removeDesktop(regular);
                if (!activeRemoved) h.workspace.currentDesktop = survivorDesktop;
                let creationEvents = 0;
                const desktopIds = new Set(h.workspace.desktops.map(desktop => desktop.id));
                h.workspace.desktopsChanged.connect(() => {
                    for (const desktop of h.workspace.desktops) {
                        if (!desktopIds.has(desktop.id)) ++creationEvents;
                        desktopIds.add(desktop.id);
                    }
                });
                h.workspace.setDesktopCount(keepRegular ? 2 : 1);
                h.flush();
                assert.equal(first.maximizeMode, 0);
                assert.equal(last.maximizeMode, 0);
                assert.equal(first.desktops[0], last.desktops[0]);
                assert.notEqual(last.desktops[0], survivorDesktop);
                assert.equal(h.workspace.currentDesktop, activeRemoved ? last.desktops[0] : survivorDesktop);
                assert.equal(survivor.maximizeMode, 3);
                assert.equal(survivor.desktops[0], survivorDesktop);
                assert.equal(h.workspace.desktops.length, 2);
                assert.equal(h.locked, false);
                if (!keepRegular) assert.ok(creationEvents > 0, "The regular replacement is created reentrantly");
                last.captionChanged.emit();
                last.setMaximize(true, true);
                h.flush();
                last.close();
                h.flush();
                assert.equal(h.workspace.desktops.length, 2);
            });
        }
    }

    test(`known limitation: removing the last regular desktop evacuates ordinary windows onto a dedicated desktop (${delay} ms)`, () => {
        const h = setup(delay);
        const regular = h.workspace.currentDesktop;
        const ordinary = h.addWindow("ordinary"), owner = h.addWindow("owner");
        owner.setMaximize(true, true);
        h.flush();
        const dedicated = h.workspace.currentDesktop;
        h.workspace.currentDesktop = regular;
        h.workspace.removeDesktop(regular);
        h.flush();
        assert.equal(owner.maximizeMode, 3);
        assert.equal(ordinary.maximizeMode, 0);
        assert.equal(owner.desktops[0], dedicated);
        assert.equal(ordinary.desktops[0], dedicated);
        assert.equal(h.workspace.desktops.length, 1);
    });
}

test("animation timers stay referenced until they fire", () => {
    const h = setup(), w = h.addWindow("app");
    w.setMaximize(true, true);
    assert.equal(h.pendingTimers, 1, "An unreferenced QTimer may be garbage-collected before it fires");
    h.flush();
    assert.equal(h.pendingTimers, 0, "Fired timers must be released");
    w.setMaximize(false, false);
    assert.equal(h.pendingTimers, 1);
    h.flush();
    assert.equal(h.pendingTimers, 0);
});
