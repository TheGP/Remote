// iPhone only. iPhone Duo shows the header's buttons in its own strip, and the message box makes room while reading.
(() => {
  addEventListener('DOMContentLoaded', () => {
    const find = id => document.getElementById(id);
    const timeline = find('timeline'), composer = find('composer'), prompt = find('prompt');
    const wide = window.remoteCodexWide;

    // The page says which buttons there are, and iOS draws them where the device has room for them.
    const start = find('new-chat'), tokens = find('conversation-info'), tokenPanel = find('conversation-usage-tooltip');
    // The Mac's screen only exists in the iPhone app, so its button is made here.
    const screen = document.createElement('button');
    Object.assign(screen, { id: 'mac-screen', type: 'button', className: 'subtle', title: 'Mac screen' });
    screen.setAttribute('aria-label', 'Mac screen');
    screen.addEventListener('click', () => window.remoteCodexScreen());
    find('choose-project').before(screen);
    const menu = [['choose-project', 'Choose project'], ['conversation-info', 'Token usage'], ['open-settings', 'Macs and servers']];
    let described = '';
    function describe() {
      const controls = {
        conversations: !wide.matches,
        start: !start.disabled,
        menu: menu.filter(([id]) => !find(id).hidden).map(([id, title]) => ({ id, title, enabled: !find(id).disabled }))
      };
      const next = JSON.stringify(controls);
      if (next === described) return;
      described = next;
      window.remoteCodexControls(controls);
    }
    window.remoteCodexControl = id => {
      if (document.querySelector('dialog[open]')) return;
      if (id === 'conversations') {
        document.activeElement?.blur();
        document.querySelector('.mobile-drawer-toggle').click();
      } else if (id === 'mac-screen') window.remoteCodexScreen();
      else if (id === 'new-chat' || menu.some(([known]) => known === id)) find(id).click();
      // Without a button on the page to leave again, the next touch closes the panel.
      if (id === 'conversation-info') {
        addEventListener('pointerdown', () => { if (tokenPanel.matches(':popover-open')) tokenPanel.hidePopover(); }, { once: true, capture: true });
      }
    };
    const watcher = new MutationObserver(describe);
    for (const button of [start, ...menu.map(([id]) => find(id))]) watcher.observe(button, { attributeFilter: ['disabled', 'hidden'] });
    wide.addEventListener('change', describe);
    describe();

    // Scrolling the chat makes the message box one line. Touching it brings back the full box with its options.
    const compact = () => document.body.classList.contains('composer-compact');
    function expand() {
      if (!compact()) return;
      const atEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 24;
      document.body.classList.remove('composer-compact');
      if (atEnd) timeline.scrollTop = timeline.scrollHeight;
    }
    let from = null;
    timeline.addEventListener('touchstart', event => { from = event.touches[0].clientY; }, { passive: true });
    timeline.addEventListener('touchmove', event => {
      // On a Duo standing like a laptop the box has its own half of the screen.
      if (from === null || compact() || document.documentElement.dataset.fold === 'horizontal') return;
      if (Math.abs(event.touches[0].clientY - from) < 10 || timeline.scrollHeight <= timeline.clientHeight) return;
      from = null;
      prompt.blur();
      document.body.classList.add('composer-compact');
    }, { passive: true });
    prompt.addEventListener('focus', expand);
    composer.addEventListener('click', event => {
      if (!compact() || event.target.closest('#send')) return;
      expand();
      if (!event.target.closest('#dictate')) prompt.focus();
    });
  });
})();
