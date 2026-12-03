// 利用規約（/terms）・プライバシーポリシー（/privacy）。仕様: doc/v2/11_general_elements.md A-8、09 §7.4
//   サーバの設定の文面を、そのままの文字（改行を保つ）で出す。HTML としては解釈しない（textContent）。
import { api, applyTheme, el } from './common.js';

const $ = (id) => document.getElementById(id);
const doc = location.pathname.replace(/\/+$/, '') === '/privacy' ? 'privacy' : 'terms';

async function main() {
  applyTheme();
  try {
    const d = await api(`/api/legal/${doc}`);
    $('l-title').textContent = d.title;
    document.title = `${d.title} — ${d.siteTitle}`;
    if (d.text) {
      $('l-text').textContent = d.text;
      if (d.updatedAt) {
        $('l-updated').textContent = `最終更新: ${new Date(d.updatedAt).toLocaleDateString('ja-JP')}`;
        $('l-updated').classList.remove('hidden');
      }
    } else {
      $('l-text').replaceChildren(el('p', { class: 'muted', text: `${d.title}はまだ用意されていません（サーバの管理者が設定します）。` }));
    }
  } catch (e) {
    $('l-title').textContent = '読み込めません';
  }
}

main();
