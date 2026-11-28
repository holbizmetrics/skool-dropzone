// Paste into DevTools console on a Skool call page while someone has the
// yellow speaker frame. Copies a report to the clipboard. Read-only.
var NAME = "Mark Kashef";
var isY = function (s) {
  var re = /rgba?\((\d+),?\s*(\d+),?\s*(\d+)/g, m;
  while ((m = re.exec(s || ""))) {
    var r = +m[1], g = +m[2], b = +m[3];
    if (r > 180 && g > 110 && b < 180 && r - b > 50) return true;
  }
  return false;
};
var out = [];
var grids = document.querySelectorAll("[data-columns][data-rows][data-ratio]");
out.push("grids: " + grids.length);
var lab = Array.from(document.querySelectorAll("span,div,p"))
  .find(function (e) {
    return e.children.length === 0 && e.textContent.trim() === NAME;
  });
out.push("label found: " + !!lab);
var inGrid = false;
grids.forEach(function (g) { if (lab && g.contains(lab)) inGrid = true; });
out.push("label inside a grid: " + inGrid);
var all = document.querySelectorAll("*");
for (var i = 0; i < all.length; i++) {
  var el = all[i];
  [null, "::before", "::after"].forEach(function (ps) {
    var c = getComputedStyle(el, ps);
    var hit = [];
    if (isY(c.borderTopColor) && parseFloat(c.borderTopWidth) > 0) hit.push("border " + c.borderTopColor + " " + c.borderTopWidth + " " + c.borderTopStyle);
    if (isY(c.outlineColor) && parseFloat(c.outlineWidth) > 0) hit.push("outline " + c.outlineColor);
    if (isY(c.boxShadow)) hit.push("shadow " + c.boxShadow.slice(0, 90));
    if (!hit.length) return;
    var holds = lab ? el.contains(lab) : false;
    var near = lab && el.parentElement ? el.parentElement.contains(lab) : false;
    out.push(el.tagName + (ps || "") + " ." + String(el.className).slice(0, 50) +
      " | holdsLabel=" + holds + " siblingOfLabelBranch=" + near + " | " + hit.join(" ; "));
  });
}
copy(out.join("\n"));
console.log(out.length + " lines copied");
