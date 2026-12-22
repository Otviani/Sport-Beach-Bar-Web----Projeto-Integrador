// public/js/menu.js
// Menu das páginas públicas:
// - computador: botão que recolhe o menu (só ícones) e lembra a escolha;
// - celular: gaveta aberta pelas 3 barrinhas do cabeçalho.
// É carregado no <head> para o menu já aparecer recolhido, sem "piscar".

(() => {
  const STORAGE_KEY = 'menuRecolhido';
  const root = document.documentElement;

  // O localStorage pode estar bloqueado (ex.: navegação privada);
  // nesse caso o menu funciona, só não lembra a escolha.
  function readCollapsed() {
    try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch (e) { return false; }
  }

  function saveCollapsed(collapsed) {
    try { localStorage.setItem(STORAGE_KEY, collapsed ? '1' : '0'); } catch (e) { /* ignora */ }
  }

  root.classList.toggle('menu-collapsed', readCollapsed());

  document.addEventListener('DOMContentLoaded', () => {
    const collapseBtn = document.querySelector('.sidebar__collapse');
    const openBtn = document.querySelector('.topbar__menu');
    const closeBtn = document.querySelector('.sidebar__close');
    const overlay = document.querySelector('.menu-overlay');
    const behindDrawer = document.querySelectorAll('.topbar, .main');

    // Computador: recolher / expandir
    function setCollapsed(collapsed) {
      root.classList.toggle('menu-collapsed', collapsed);
      const text = collapsed ? 'Expandir menu' : 'Recolher menu';
      collapseBtn.setAttribute('aria-label', text);
      collapseBtn.title = text;
      collapseBtn.setAttribute('aria-expanded', String(!collapsed));

      // Só com ícones, o nome de cada página aparece ao passar o mouse
      document.querySelectorAll('.sidebar .nav-btn').forEach((link) => {
        link.title = collapsed ? link.querySelector('.nav-btn__label').textContent : '';
      });
    }

    setCollapsed(readCollapsed());

    collapseBtn.addEventListener('click', () => {
      const collapsed = !root.classList.contains('menu-collapsed');
      setCollapsed(collapsed);
      saveCollapsed(collapsed);
    });

    // Celular: abrir / fechar a gaveta
    function setOpen(open) {
      if (open === root.classList.contains('menu-open')) return;
      root.classList.toggle('menu-open', open);
      openBtn.setAttribute('aria-expanded', String(open));
      behindDrawer.forEach((el) => { el.inert = open; });
      (open ? closeBtn : openBtn).focus();
    }

    openBtn.addEventListener('click', () => setOpen(true));
    closeBtn.addEventListener('click', () => setOpen(false));
    overlay.addEventListener('click', () => setOpen(false));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') setOpen(false);
    });

    // Girou o aparelho ou aumentou a janela: a gaveta não existe mais
    window.matchMedia('(min-width: 781px)').addEventListener('change', () => setOpen(false));

    // Voltar pelo navegador não deve mostrar a gaveta ainda aberta
    window.addEventListener('pagehide', () => setOpen(false));
  });
})();
