/**
 * The element names a selector of one bare word may legitimately mean: HTML
 * (current and obsolete names browsers still parse), SVG and MathML, in
 * lower case. A bare word that is none of these (and has no hyphen, so is no
 * custom element) matches nothing on an ordinary page. MathML's `<none>` is
 * left out on purpose: it only appears inside `<mmultiscripts>`, and "none"
 * is how a caller says "no wait", which is worth reporting.
 */
export const ELEMENT_NAMES = new Set(
  [
    // HTML
    "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas " +
      "caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed " +
      "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i " +
      "iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript " +
      "object ol optgroup option output p param picture pre progress q rb rp rt rtc ruby s samp " +
      "script search section select selectedcontent slot small source span strong style sub " +
      "summary sup table tbody td template textarea tfoot th thead time title tr track u ul var " +
      "video wbr",
    // Obsolete HTML that browsers still parse into elements
    "acronym applet basefont bgsound big blink center dir fencedframe font frame frameset " +
      "isindex keygen listing marquee menuitem multicol nextid nobr noembed noframes plaintext " +
      "portal spacer strike tt xmp",
    // SVG, including SVG 1.1 names some pages still carry
    "svg animate animatemotion animatetransform circle clippath defs desc discard ellipse " +
      "feblend fecolormatrix fecomponenttransfer fecomposite feconvolvematrix fediffuselighting " +
      "fedisplacementmap fedistantlight fedropshadow feflood fefunca fefuncb fefuncg fefuncr " +
      "fegaussianblur feimage femerge femergenode femorphology feoffset fepointlight " +
      "fespecularlighting fespotlight fetile feturbulence filter foreignobject g image line " +
      "lineargradient marker mask metadata mpath path pattern polygon polyline radialgradient " +
      "rect set stop switch symbol text textpath tspan use view altglyph altglyphdef " +
      "altglyphitem animatecolor cursor glyph glyphref hkern tref vkern",
    // MathML
    "math maction annotation menclose merror mfenced mfrac mi mmultiscripts mn mo mover " +
      "mpadded mphantom mprescripts mroot mrow ms mspace msqrt mstyle msub msubsup msup mtable " +
      "mtd mtext mtr munder munderover semantics",
  ]
    .join(" ")
    .split(" "),
);
