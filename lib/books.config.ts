// sources/ に置いたPDFを1冊ずつ登録。file 以外は省略できます。
export default [
  {
    file: "佐野 - 1930 - 神理教々祖御日誌 2.pdf",
    title: '神理教々祖御日誌',
    author: '佐野経彦 著',
    range: [16, 100], // OCRと日次生成に使う範囲（両端を含む）
    // pid: '1025380', // NDL原典リンク・旧OCRデータを使う場合
  },
] as const
