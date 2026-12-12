// components/stats/bar-track.ts
// The height reference for a percentage-height bar in a column chart.
//
// Every column chart on both statistics dashboards draws
//   <div class="flex h-36 items-end">   <- fixed height, items-end
//     <div class="flex flex-1 flex-col">  <- the column
//       <span>count</span>
//       <span style="height: 62%">        <- the bar
//       <span>label</span>
// and the bar's percentage resolved against NOTHING: `items-end` stops the column
// stretching, so the column's height is content-based and therefore indefinite, and a
// percentage height against an indefinite containing block computes to `auto`. Every bar
// fell back to its own `minHeight: 3` — measured in headless Chromium, 100 %, 50 % and
// 10 % all rendered 3 px, i.e. six charts drew a flat line whatever the data said.
//
// The fix is two-part and both halves are needed: `h-full` on the COLUMN (an explicit
// height against the row's definite `h-36`, which `items-end` cannot suppress), and this
// TRACK around the bar — a flex-1 box that takes the height left over after the count and
// axis labels, so the bar's percentage is a share of the plot area rather than of the
// whole column including its text. Same measurement after: 110 / 55 / 11 px.
export const BAR_TRACK = 'flex w-full flex-1 items-end'
