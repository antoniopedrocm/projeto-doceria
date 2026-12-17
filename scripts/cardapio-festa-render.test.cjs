const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {JSDOM} = require('jsdom');

const html = readFileSync(join(__dirname, '../crm/public/cardapio-festa.html'), 'utf8');
const menuFunctions = html.slice(html.indexOf('function renderMenu()'), html.indexOf('function updateCartInfo()'));
const normalize = html.slice(html.indexOf('function normalizeActiveProducts('), html.indexOf('function findLatestProductForCartItem('));

test('Festas renders catalog text literally and updates the cart through DOM listeners', () => {
  const dom = new JSDOM('<main></main><nav></nav><aside></aside>', {
    url: 'https://example.test/cardapio-festa',
    runScripts: 'outside-only',
  });
  try {
    const {window} = dom;
    const marker = '<b title="aspas">Doce & bolo</b>';
    window.products = [
      {id: 'valid', nome: marker, descricao: marker, categoria: 'Festas', subcategoria: marker,
        imageUrl: 'javascript:void(0)', preco: 5.5, estoque: 2},
      {id: 'out', nome: 'Último', categoria: 'Festas', subcategoria: '__proto__', preco: 1, estoque: 0},
      {id: 'other', categoria: 'Delivery', preco: 1},
      {id: 'hidden', categoria: 'Festas', preco: 1, status: 'Inativo'},
      {id: 'bad-price', categoria: 'Festas', preco: '<b>4</b>'},
      {id: "invalid'\u0022", categoria: 'Festas', preco: 1},
    ];
    window.eval(`
      const productList = document.querySelector('main');
      const subcategoryNav = document.querySelector('nav');
      const cartItemsContainer = document.querySelector('aside');
      const publicStore = {catalog: {category: 'Festas'}};
      const subcategoryOrder = [];
      const setupScrollSpy = () => {};
      const updateCartInfo = () => {};
      const persistCheckoutState = () => {};
      const showToast = () => {};
      const escapeCheckoutText = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
      ${normalize}
      const allProducts = normalizeActiveProducts(window.products);
      let cart = [];
      ${menuFunctions}
      renderMenu();
    `);
    const {document} = window;
    assert.deepEqual(Array.from(document.querySelectorAll('h2'), node => node.textContent), [marker, '__proto__']);
    assert.equal(document.querySelector('h3').textContent, marker);
    assert.equal(document.querySelector('main p').textContent, marker);
    assert.equal(document.querySelector('img').alt, marker);
    assert.match(document.querySelector('img').src, /^https:\/\/placehold\.co\//);
    assert.equal(document.querySelector('main span').textContent, 'R$ 5.50');
    assert.equal(document.querySelectorAll('main button').length, 2);
    assert.equal(document.querySelectorAll('main button')[1].disabled, true);
    assert.equal(document.querySelector('b,[onclick],[onerror]'), null);
    document.querySelector('main button').click();
    assert.equal(document.querySelector('aside p').textContent, marker);
    document.querySelector('[data-cart-action="plus"]').click();
    assert.equal(document.querySelector('aside span').textContent, '2');
    document.querySelector('[data-cart-action="minus"]').click();
    assert.equal(document.querySelector('aside span').textContent, '1');
    document.querySelector('[data-cart-action="remove"]').click();
    assert.match(document.querySelector('aside').textContent, /carrinho está vazio/);
    assert.equal(window.productImageUrl('https://example.test/foto.png', 'fallback'), 'https://example.test/foto.png');
    assert.equal(window.productImageUrl('https://user:pass@example.test/foto.png', 'fallback'), 'fallback');
    assert.equal(window.productImageUrl('https://[', 'fallback'), 'fallback');
  } finally {
    dom.window.close();
  }
});
