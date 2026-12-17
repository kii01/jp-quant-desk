# 日本株 戦略検証デスク

Carm1ne さんの X の記事（2026-12-12）の「戦略を再現して、攻撃して、判定する」研究デスクを、
日本株（東証プライム）向けに組み直したものです。AI は呼ばず、コードだけで毎晩動きます。

## 中身
- `engine.js` 4つの戦略と、研究ルール（直近24か月の封印・コスト・合格条件・攻撃）
- `nightly.js` JPX の銘柄一覧と Yahoo Finance の日足を取り、検証して `site/results.json` を書く
- `xls.js` JPX の銘柄一覧（.xls）を読む小さな読み取り器
- `site/index.html` スマホで見る結果の画面（results.json を読むだけ）
- `.github/workflows/nightly.yml` 平日19時（日本時間）に GitHub Actions で検証し、GitHub Pages に出す

## 置き方（GitHub、無料）
1. このフォルダを公開リポジトリに置く（.gitignore の data/ は株価のキャッシュなので入れない）
2. Settings → Pages → Build and deployment の Source を「GitHub Actions」にする
3. Actions → nightly → Run workflow で1回目を手で動かす（初回は全銘柄の株価を取るので10分前後）
4. 出てきた Pages のアドレスを iPhone の Safari で開き、共有 → ホーム画面に追加

## 手元で試す
- `node nightly.js --synthetic --out preview` ネットなしで作り物のデータの見本を作る
- `node nightly.js --limit 50` 銘柄を50に絞って本物のデータで試す

## 元の記事との違い
- 戦略は6つのうち4つ（時系列モメンタム、低ベータ、統計的裁定、WorldQuant 数式）。
  VIX の分散リスクプレミアムは日経VIの無料データがないため、FRB議長の声のトーンは音声AIが要るため外した
- 批評役の2つ目のAIはなし。代わりに同じ攻撃（コスト2倍、近い設定、1日遅れ）を毎晩コードで機械的にかける
- コストは日本株向けに片道0.10%、売りに年1.1%の貸株料。時系列モメンタムは TOPIX-17 業種ETF、統計的裁定のヘッジも業種ETF
- 紙の売買（Alpaca）と実弾への段階は作っていない。結果は「検証どおりに動かした場合の候補」を表示するだけ
- 今のプライム銘柄で過去をさかのぼるので、上場廃止銘柄が抜けて成績は良く出やすい（生存バイアス）
