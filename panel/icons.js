// Icons of Phosphor (https://phosphoricons.com, MIT license): the sandbox of the
// panel cannot load the font of the application.
const ICON_PATHS = {
  refresh:
    "M960 736v-192c0-17.673-14.327-32-32-32v0h-192c-17.673 0-32 14.327-32 32s14.327 32 32 32v0h109.6l-107.36 98.4c-57.905 57.883-137.887 93.683-226.231 93.683-176.731 0-320-143.269-320-320s143.269-320 320-320c85.071 0 162.388 33.196 219.705 87.341l-0.154-0.144c5.723 5.422 13.472 8.756 22 8.756 17.682 0 32.016-14.334 32.016-32.016 0-9.154-3.842-17.411-10.002-23.246l-0.015-0.014c-68.29-64.864-160.837-104.761-262.702-104.761-0.302 0-0.603 0-0.905 0.001h-5.233c-209.803 2.965-378.741 173.736-378.741 383.964 0 212.077 171.923 384 384 384 105.786 0 201.582-42.776 271.032-111.975l-0.011 0.011 113-103.2v119.2c0 17.673 14.327 32 32 32s32-14.327 32-32v0z",
  chevron:
    "M726.64 425.36l-320-320c-5.794-5.794-13.799-9.378-22.64-9.378-17.683 0-32.018 14.335-32.018 32.018 0 8.841 3.584 16.846 9.378 22.64l297.4 297.36-297.4 297.36c-5.794 5.794-9.378 13.799-9.378 22.64 0 17.683 14.335 32.018 32.018 32.018 8.841 0 16.846-3.584 22.64-9.378v0l320-320c5.798-5.792 9.385-13.797 9.385-22.64s-3.587-16.848-9.385-22.64v0z",
};

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** Draws an icon; it follows the color of the text. */
function icon(name, size = 16) {
  const drawing = document.createElementNS(SVG_NAMESPACE, "svg");
  drawing.setAttribute("viewBox", "0 0 1024 1024");
  drawing.setAttribute("width", size);
  drawing.setAttribute("height", size);
  drawing.setAttribute("fill", "currentColor");
  drawing.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NAMESPACE, "path");
  // The glyphs of a font are drawn upwards from their baseline.
  path.setAttribute("transform", "translate(0 960) scale(1 -1)");
  path.setAttribute("d", ICON_PATHS[name]);
  drawing.append(path);
  return drawing;
}
