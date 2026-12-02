// Run with: node --test --test-isolation=none tests/config-changes.test.cjs
//
// Covers configuration-driven behavior that the desktop-removal tests only
// exercise at their defaults:
//   1. handleMaximized / handleFullscreen toggles
//   2. moveToLast desktop positioning
//   3. enableIfOnlyOne multi-monitor skip, also when screens come and go
//   4. exclusiveDesktops unrelated-window relocation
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

// config keys are read from `config`; smoothAnimationTime is always honored;
// screenCount controls workspace.screens.length, setScreens changes it later.
// prepare is called with addWindow before the script starts.
function setup(config = {}, animationTime = 700, prepare = null)
{
    const timers = [], windows = [], deleted = new Set(), panelCalls = [];
    const screenCount = config.screenCount ?? 1;
    let nextId = 0;
    let currentDesktop;
    const workspace = {
        desktops: [], screens: Array.from({ length: screenCount }, () => ({})),
        windowAdded: signal(), windowActivated: signal(), windowRemoved: signal(),
        desktopsChanged: signal(), currentDesktopChanged: signal(),
        screensChanged: signal(), activeWindow: null,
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
            this.desktopsChanged.emit();
            deleted.add(desktop);
        }
    };
    workspace.createDesktop(0, "User desktop");
    workspace.currentDesktop = workspace.desktops[0];
    const options = { configChanged: signal() };
    // What the settings dialog wrote to the file but KWin has not read yet.
    const savedToFile = {}, rereads = [];
    const context = vm.createContext({
        workspace, options, KWin: { MaximizeArea: 0 }, print() {},
        // A call with a callback is the request to KWin to read its
        // configuration file again. Anything else goes to the panels.
        callDBus(...args) {
            if (typeof args.at(-1) !== "function") return panelCalls.push(args);
            rereads.push(args.slice(0, 4).join(" "));
            Object.assign(config, savedToFile);
            args.at(-1)();
        },
        readConfig(key, fallback) {
            return key === "smoothAnimationTime" ? animationTime : (config[key] ?? fallback);
        },
        QTimer: class {
            constructor() { this.timeout = signal(); }
            start() { timers.push(Object.assign(() => this.timeout.emit(), { interval: this.interval })); }
        }
    });
    if (prepare) prepare(addWindow);
    vm.runInContext(source, context);
    function addWindow(id, skipTaskbar = false)
    {
        let desktops = [workspace.currentDesktop], closed = false;
        let maximizedMode = 0, fullScreen = false;
        const window = {
            internalId: id, caption: id, resourceClass: id, normalWindow: true,
            maximizable: true, fullScreenable: true, width: 800, height: 600,
            minimized: false, skipTaskbar,
            get maximizeMode() { return maximizedMode; },
            setMaximize(vertically, horizontally) {
                const mode = (vertically ? 1 : 0) | (horizontally ? 2 : 0);
                if (mode === maximizedMode) return;
                this.maximizedAboutToChange.emit(mode);
                maximizedMode = mode;
            },
            get fullScreen() { return fullScreen; },
            set fullScreen(value) {
                if (fullScreen === value) return;
                fullScreen = value;
                this.fullScreenChanged.emit();
            },
            maximizedAboutToChange: signal(), minimizedChanged: signal(),
            fullScreenChanged: signal(), captionChanged: signal(), closed: signal(),
            move: false, interactiveMoveResizeStarted: signal(), interactiveMoveResizeFinished: signal(),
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
        // What the settings dialog does: new values, then KWin reads its
        // configuration again.
        reconfigure(changes = {}) { Object.assign(config, changes); options.configChanged.emit(); },
        // The settings dialog only writes the file.
        saveInDialog(changes) { Object.assign(savedToFile, changes); },
        closeWindow(resourceClass) { workspace.windowRemoved.emit({ resourceClass }); },
        rereads,
        step() { assert.ok(timers.length); timers.shift()(); },
        flush() { while (timers.length) timers.shift()(); },
        setScreens(count) {
            workspace.screens = Array.from({ length: count }, () => ({}));
            workspace.screensChanged.emit();
        },
        timerIntervals() { return timers.map(timer => timer.interval); }
    };
}

//
// 1) handleMaximized / handleFullscreen toggles
//

test("handleMaximized=false leaves maximized windows on a regular desktop", () => {
    const h = setup({ handleMaximized: false });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1, "No dedicated desktop may be created");
    assert.equal(w.desktops[0], regular);
    assert.equal(w.desktops.length, 1);
});

test("handleFullscreen=false leaves fullscreen windows on a regular desktop", () => {
    const h = setup({ handleFullscreen: false });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("app");
    w.fullScreen = true;
    h.flush();
    assert.equal(h.workspace.desktops.length, 1, "No dedicated desktop may be created");
    assert.equal(w.desktops[0], regular);
    assert.equal(w.fullScreen, true);
});

test("handleMaximized=false keeps fullscreen handling enabled", () => {
    const h = setup({ handleMaximized: false });
    const w = h.addWindow("app");
    w.fullScreen = true;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2, "Fullscreen still creates a dedicated desktop");
    assert.notEqual(w.desktops[0], h.workspace.desktops[0]);
});

test("handleFullscreen=false keeps maximized handling enabled", () => {
    const h = setup({ handleFullscreen: false });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2, "Maximize still creates a dedicated desktop");
    assert.notEqual(w.desktops[0], h.workspace.desktops[0]);
});

test("handleMaximized=false still restores a minimized fullscreen window", () => {
    const h = setup({ handleMaximized: false }, 0), w = h.addWindow("video");
    const regular = h.workspace.currentDesktop;
    w.fullScreen = true;
    assert.equal(h.workspace.desktops.length, 2);
    w.minimized = true;
    w.minimizedChanged.emit();
    assert.equal(h.workspace.desktops.length, 1, "Minimizing must release the dedicated desktop");
    assert.equal(h.workspace.currentDesktop, regular);
    w.minimized = false;
    w.minimizedChanged.emit();
    assert.equal(h.workspace.desktops.length, 2, "Unminimizing a fullscreen window manages it again");
    assert.equal(w.desktops[0], h.workspace.currentDesktop);
});

test("both disabled means a maximized fullscreen window never moves", () => {
    const h = setup({ handleFullscreen: false, handleMaximized: false });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
    assert.equal(w.desktops[0], regular);
});

//
// 2) moveToLast desktop positioning
//

test("moveToLast=false inserts the dedicated desktop right after the current one", () => {
    const h = setup({ moveToLast: false });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    // The new desktop sits at index 1, immediately after the source.
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], h.workspace.desktops[1]);
});

test("moveToLast=true appends the dedicated desktop at the end", () => {
    const h = setup({ moveToLast: true });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], h.workspace.desktops.at(-1));
});

test("moveToLast=true keeps an earlier maximized window on its desktop for a later maximize", () => {
    const h = setup({ moveToLast: true });
    const first = h.addWindow("first");
    first.setMaximize(true, true);
    h.flush();
    const firstDesktop = first.desktops[0];
    const last = h.addWindow("last");
    last.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 3);
    assert.equal(first.desktops[0], firstDesktop, "Earlier window stays put");
    assert.equal(last.desktops[0], h.workspace.desktops.at(-1), "Newest maximize lands at the end");
});

test("moveToLast=true restores normally and cleans up its appended desktop", () => {
    const h = setup({ moveToLast: true });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    w.setMaximize(false, false);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
    assert.equal(w.desktops[0], h.workspace.desktops[0]);
});

//
// 3) enableIfOnlyOne multi-monitor skip
//

test("enableIfOnlyOne=true with one screen still moves the window", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 1 });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.notEqual(w.desktops[0], h.workspace.desktops[0]);
});

test("enableIfOnlyOne=true with multiple screens keeps the window in place", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1, "No dedicated desktop on multiple monitors");
    assert.equal(w.desktops[0], regular);
    assert.equal(w.desktops.length, 1);
});

test("enableIfOnlyOne=false ignores the monitor count", () => {
    const h = setup({ enableIfOnlyOne: false, screenCount: 2 });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2, "Dedicated desktop created regardless of screens");
});

// Two maximized windows on a single screen: [regular, a, b].
function twoDedicated(config = {}, animationTime = 700)
{
    const h = setup({ enableIfOnlyOne: true, ...config }, animationTime);
    const regular = h.workspace.currentDesktop;
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    h.workspace.currentDesktop = regular;
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    h.workspace.currentDesktop = regular;
    assert.deepEqual(h.workspace.desktops, [regular, b.desktops[0], a.desktops[0]]);
    return { h, regular, a, b };
}

test("a second screen takes the dedicated desktops away", () => {
    const { h, regular, a, b } = twoDedicated();
    h.workspace.currentDesktop = a.desktops[0];
    h.workspace.activeWindow = a;
    h.setScreens(2);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular], "Both dedicated desktops are removed");
    assert.deepEqual(a.desktops, [regular]);
    assert.deepEqual(b.desktops, [regular]);
    assert.equal(a.maximizeMode, 3, "The windows stay maximized");
    assert.equal(b.maximizeMode, 3);
    assert.equal(h.workspace.currentDesktop, regular);
    h.setScreens(3);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular], "A third screen changes nothing");
});

test("without an active window the workspace shows a regular desktop when the desktops go away", () => {
    const { h, regular, a } = twoDedicated();
    h.workspace.currentDesktop = a.desktops[0];
    h.setScreens(2);
    h.step();
    assert.equal(h.workspace.currentDesktop, regular, "Not the desktop that is about to be removed");
    assert.equal(h.workspace.activeWindow, null);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular]);
    assert.equal(h.workspace.currentDesktop, regular);
});

test("the desktops go away without an animation as well", () => {
    const { h, regular, a, b } = twoDedicated({}, 0);
    h.workspace.currentDesktop = a.desktops[0];
    h.setScreens(2);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular]);
    assert.deepEqual(a.desktops, [regular]);
    assert.deepEqual(b.desktops, [regular]);
    assert.equal(h.workspace.currentDesktop, regular);
});

test("the windows give up their desktops at once, without waiting for the screens to settle", () => {
    const { h } = twoDedicated();
    h.setScreens(2);
    assert.deepEqual(h.timerIntervals(), [1]);
});

test("back on a single screen the maximized windows get their desktops again", () => {
    const { h, regular, a, b } = twoDedicated();
    h.setScreens(2);
    h.flush();
    h.setScreens(1);
    assert.equal(h.workspace.desktops.length, 1, "Nothing happens before the screens have settled");
    assert.deepEqual(h.timerIntervals(), [2000]);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular, a.desktops[0], b.desktops[0]]);
    assert.notEqual(a.desktops[0], regular);
    assert.notEqual(b.desktops[0], regular);
    assert.notEqual(a.desktops[0], b.desktops[0]);
    assert.equal(h.workspace.currentDesktop, regular, "Without an active window the desktop shown stays");
});

test("a window maximized while several screens are in use gets its desktop on a single screen", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    const small = h.addWindow("small");
    const popup = h.addWindow("popup", true);
    popup.setMaximize(true, true);
    h.flush();
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.notEqual(w.desktops[0], regular);
    assert.deepEqual(small.desktops, [regular], "A window that is not maximized stays");
    assert.deepEqual(popup.desktops, [regular], "A window the script does not handle stays");
});

test("a window that was maximized before the script started gets its desktop on a single screen", () => {
    let old;
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 }, 700, addWindow => {
        old = addWindow("old");
        old.setMaximize(true, true);
    });
    const regular = h.workspace.currentDesktop;
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.notEqual(old.desktops[0], regular);
});

test("a fullscreen window follows the number of screens too", () => {
    const h = setup({ enableIfOnlyOne: true });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("video");
    w.fullScreen = true;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    h.setScreens(2);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular]);
    assert.equal(w.fullScreen, true, "The window stays fullscreen");
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.notEqual(w.desktops[0], regular);
});

// KWin activates another window when it is made to show another desktop.
function passFocusOn(h, window)
{
    h.workspace.currentDesktopChanged.connect(() => { h.workspace.activeWindow = window; });
}

test("the workspace stays with the active window when the desktops come back", () => {
    const { h, a, b } = twoDedicated();
    h.setScreens(2);
    h.flush();
    h.workspace.activeWindow = a;
    passFocusOn(h, b);
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.currentDesktop, a.desktops[0]);
    assert.notEqual(a.desktops[0], b.desktops[0]);
    assert.equal(h.workspace.activeWindow, a, "The window is active again");
});

test("the workspace stays with the active window when the desktops go away", () => {
    const h = setup({ enableIfOnlyOne: true });
    const first = h.workspace.currentDesktop;
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    // A second regular desktop after the dedicated one, with its own maximized window.
    h.workspace.createDesktop(2, "Second");
    const second = h.workspace.desktops[2];
    h.workspace.currentDesktop = second;
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [first, a.desktops[0], second, b.desktops[0]]);
    h.workspace.currentDesktop = a.desktops[0];
    h.workspace.activeWindow = a;
    passFocusOn(h, b);
    h.setScreens(2);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [first, second]);
    assert.deepEqual(a.desktops, [first], "Each window returns to the regular desktop before its own");
    assert.deepEqual(b.desktops, [second]);
    assert.equal(h.workspace.currentDesktop, first, "The active window is shown");
    assert.equal(h.workspace.activeWindow, a, "The window is active again");
});

test("the active window keeps the desktop shown if it is on several desktops", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const first = h.workspace.currentDesktop;
    h.workspace.createDesktop(1, "Second");
    const second = h.workspace.desktops[1];
    h.workspace.currentDesktop = second;
    const pinned = h.addWindow("pinned");
    pinned.desktops = [first, second];
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.workspace.activeWindow = pinned;
    h.setScreens(1);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [first, second, w.desktops[0]]);
    assert.equal(h.workspace.currentDesktop, second);
});

test("the desktops only come back once the screens have been left alone", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    h.setScreens(1);
    h.setScreens(2);
    h.setScreens(1);
    h.step();
    assert.equal(h.workspace.desktops.length, 1, "The first change is not the last one");
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
});

test("a screen that is gone only for a moment changes nothing", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    let changes = 0;
    h.workspace.desktopsChanged.connect(() => ++changes);
    h.setScreens(1);
    h.setScreens(2);
    h.flush();
    assert.equal(changes, 0, "No desktop may be created for the moment with one screen");
    assert.equal(h.workspace.desktops.length, 1);
});

test("a second screen that is there only for a moment takes the desktops away and brings them back", () => {
    const { h, regular, a, b } = twoDedicated();
    h.setScreens(2);
    h.step();
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.desktops.length, 3);
    assert.notEqual(a.desktops[0], regular);
    assert.notEqual(b.desktops[0], regular);
});

test("a change of the screens that leaves their number alone changes nothing", () => {
    const config = { enableIfOnlyOne: true, desktopLimit: 1 };
    const h = setup(config);
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1, "The desktop limit keeps the window where it is");
    config.desktopLimit = Infinity;
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("a minimized window gets no desktop when the screens change", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const regular = h.workspace.currentDesktop;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    w.minimized = true;
    w.minimizedChanged.emit();
    h.setScreens(1);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular]);
});

test("enableIfOnlyOne=false ignores screens that come and go", () => {
    const h = setup();
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    const dedicated = w.desktops[0];
    h.setScreens(2);
    assert.deepEqual(h.timerIntervals(), [], "Nothing is even scheduled");
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.deepEqual(w.desktops, [dedicated]);
    h.setScreens(1);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.deepEqual(w.desktops, [dedicated]);
});

test("a window maximized before the screens have settled waits with the others", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const regular = h.workspace.currentDesktop;
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.setScreens(1);
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    assert.deepEqual(h.workspace.desktops, [regular], "Not before the screens have settled");
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular, a.desktops[0], b.desktops[0]]);
    assert.notEqual(a.desktops[0], b.desktops[0]);
});

test("a window that kept its desktop because it was being dragged keeps where it came from", () => {
    const h = setup({ enableIfOnlyOne: true, returnToOriginOnClose: true, exclusiveDesktops: false });
    const regular = h.workspace.currentDesktop;
    const c = h.addWindow("c");
    c.setMaximize(true, true);
    h.flush();
    // d is maximized from the desktop of c, and is being dragged while a
    // second screen comes and goes.
    const d = h.addWindow("d");
    d.setMaximize(true, true);
    h.flush();
    const own = d.desktops[0];
    d.move = true;
    d.interactiveMoveResizeStarted.emit();
    h.setScreens(2);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular, own], "Only the window that is not dragged gives up its desktop");
    h.setScreens(1);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [regular, own, c.desktops[0]]);
    h.workspace.currentDesktop = own;
    d.close();
    h.flush();
    assert.equal(h.workspace.currentDesktop, c.desktops[0], "It came from the desktop of c, not from the one shown");
});

test("windows that get their desktops back come from the desktop that was shown", () => {
    const { h, regular, a, b } = twoDedicated({ returnToOriginOnClose: true }), second = (() => {
        h.workspace.createDesktop(0, "First");
        return regular;
    })();
    const first = h.workspace.desktops[0];
    h.setScreens(2);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [first, second]);
    assert.deepEqual(b.desktops, [second]);
    h.setScreens(1);
    h.flush();
    assert.deepEqual(h.workspace.desktops, [first, second, a.desktops[0], b.desktops[0]]);
    h.workspace.currentDesktop = b.desktops[0];
    b.close();
    h.flush();
    assert.equal(h.workspace.currentDesktop, second, "Not the desktop of the window handled before it");
});

//
// 4) exclusiveDesktops unrelated-window relocation
//

test("exclusiveDesktops=true evicts an unrelated window from a dedicated desktop", () => {
    const h = setup();
    const owner = h.addWindow("owner");
    owner.setMaximize(true, true);
    h.flush();
    const dedicated = h.workspace.currentDesktop;
    const other = h.addWindow("other");
    assert.notEqual(other.desktops[0], dedicated, "Unrelated window is evicted");
    assert.equal(other.desktops[0], h.workspace.desktops[0]);
});

test("exclusiveDesktops=false lets an unrelated window share the dedicated desktop", () => {
    const h = setup({ exclusiveDesktops: false });
    const owner = h.addWindow("owner");
    owner.setMaximize(true, true);
    h.flush();
    const dedicated = h.workspace.currentDesktop;
    const other = h.addWindow("other");
    assert.equal(other.desktops[0], dedicated, "Unrelated window stays by default when not exclusive");
});

//
// 5) settings changed while the script runs
//

const panelMode = h => h.panelCalls.length ? h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1] : null;

test("enableIfOnlyOne switched on while running keeps the next window in place", () => {
    const h = setup({ screenCount: 2 });
    const first = h.addWindow("first");
    first.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    h.reconfigure({ enableIfOnlyOne: true });
    h.flush();
    // What becomes of the desktop that exists is not the point here.
    const desktops = h.workspace.desktops.length;
    h.workspace.currentDesktop = h.workspace.desktops[0];
    const second = h.addWindow("second");
    second.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, desktops, "No dedicated desktop on multiple monitors");
    assert.equal(second.desktops[0], h.workspace.desktops[0]);
});

test("enableIfOnlyOne switched off while running gives a maximized window its desktop", () => {
    const h = setup({ enableIfOnlyOne: true, screenCount: 2 });
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
    h.reconfigure({ enableIfOnlyOne: false });
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], h.workspace.desktops[1]);
});

for (const kind of ["Maximized", "Fullscreen"])
{
    const enter = w => kind === "Maximized" ? w.setMaximize(true, true) : (w.fullScreen = true);
    const leave = w => kind === "Maximized" ? w.setMaximize(false, false) : (w.fullScreen = false);

    test(`handle${kind} switched off while running returns the window to a regular desktop`, () => {
        const h = setup(), regular = h.workspace.currentDesktop;
        const w = h.addWindow("app");
        enter(w);
        h.flush();
        assert.equal(h.workspace.desktops.length, 2);
        h.reconfigure({ ["handle" + kind]: false });
        h.flush();
        assert.deepEqual(h.workspace.desktops, [regular]);
        assert.deepEqual(w.desktops, [regular]);
        leave(w);
        enter(w);
        h.flush();
        assert.deepEqual(h.workspace.desktops, [regular], "And it is not handled anymore");
    });

    test(`handle${kind} switched on while running gives the window its desktop`, () => {
        const h = setup({ ["handle" + kind]: false });
        const w = h.addWindow("app");
        enter(w);
        h.flush();
        assert.equal(h.workspace.desktops.length, 1);
        h.reconfigure({ ["handle" + kind]: true });
        h.flush();
        assert.equal(h.workspace.desktops.length, 2);
        assert.equal(w.desktops[0], h.workspace.desktops[1]);
        leave(w);
        h.flush();
        assert.equal(h.workspace.desktops.length, 1, "And it is handled from now on");
    });
}

test("exclusiveDesktops switched off while running lets the next window share the dedicated desktop", () => {
    const h = setup();
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    const dedicated = w.desktops[0];
    h.reconfigure({ exclusiveDesktops: false });
    const other = h.addWindow("other");
    assert.deepEqual(other.desktops, [dedicated]);
});

test("moveToLast switched on while running appends the next dedicated desktop", () => {
    const h = setup(), ws = h.workspace, regular = ws.currentDesktop;
    const first = h.addWindow("first");
    first.setMaximize(true, true);
    h.flush();
    h.reconfigure({ moveToLast: true });
    ws.currentDesktop = regular;
    const second = h.addWindow("second");
    second.setMaximize(true, true);
    h.flush();
    assert.deepEqual([first.desktops[0], second.desktops[0]], [ws.desktops[1], ws.desktops[2]]);
});

test("a window class added to SkipWindows while running is skipped from then on", () => {
    const h = setup();
    h.reconfigure({ SkipWindows: "player" });
    const w = h.addWindow("player");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("enablePanelVisibility switched on while running hides the panel on a dedicated desktop", () => {
    const h = setup();
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(panelMode(h), null);
    h.reconfigure({ enablePanelVisibility: true });
    assert.equal(panelMode(h), "dodgewindows");
});

test("enablePanelVisibility switched off while running shows the panel again and leaves it alone", () => {
    const h = setup({ enablePanelVisibility: true }), ws = h.workspace, regular = ws.currentDesktop;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    assert.equal(panelMode(h), "dodgewindows");
    h.reconfigure({ enablePanelVisibility: false });
    assert.equal(panelMode(h), "none");
    const calls = h.panelCalls.length;
    ws.currentDesktop = regular;
    ws.currentDesktop = w.desktops[0];
    assert.equal(h.panelCalls.length, calls);
});

test("reading the settings again without a change does nothing", () => {
    const h = setup({ enablePanelVisibility: true, screenCount: 2, enableIfOnlyOne: true }), ws = h.workspace;
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    const before = [ws.desktops.length, h.panelCalls.length, w.desktops[0]];
    h.reconfigure();
    h.flush();
    assert.deepEqual([ws.desktops.length, h.panelCalls.length, w.desktops[0]], before);
});

test("settings saved in the dialog apply when the window of System Settings closes", () => {
    const h = setup({ screenCount: 2 });
    const first = h.addWindow("first");
    first.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    first.setMaximize(false, false);
    h.flush();
    h.saveInDialog({ enableIfOnlyOne: true });
    first.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 2, "KWin has not read the file yet");
    first.setMaximize(false, false);
    h.flush();
    h.closeWindow("systemsettings");
    assert.deepEqual(h.rereads, ["org.kde.KWin /Scripting org.kde.kwin.Scripting start"]);
    first.setMaximize(true, true);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1, "Now the setting is in effect");
});

test("closing any other window does not make KWin read its configuration", () => {
    const h = setup();
    h.saveInDialog({ handleMaximized: false });
    h.closeWindow("konsole");
    h.addWindow("app").close();
    assert.deepEqual(h.rereads, []);
});
