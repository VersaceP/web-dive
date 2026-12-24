// 产品形象“小猫”，照原图描成矢量，这样耳朵、眼睛、嘴、爪子才能分别动。坐标沿用原图的 1254×1254。
// 圣诞装扮（帽子、围巾）单独成组，过完节在 svg 上去掉 festive 这个类就没有了。
// 它趴在输入框的上沿，爪子搭在框里。

const CAT = (() => {
  const EAR_L = 'M15 15C200 75 370 140 520 230L300 560L138 535C80 400 40 200 15 15Z';
  const EAR_R = 'M1250 62C1080 70 900 120 730 225L900 640L1042 672C1150 480 1215 280 1250 62Z';
  const HEAD = 'M485 217C570 192 670 192 750 215C930 280 1049 450 1049 642C1042 740 990 815 925 873C840 955 720 1002 600 1000C380 995 190 860 140 712C115 640 118 580 135 535C170 400 300 280 485 217Z';
  const EYE_L = 'M416 260C280 295 152 400 152 545C152 640 215 702 300 702C360 702 400 680 428 655L462 612C415 520 395 390 416 260Z';
  const EYE_R = 'M848 269C940 320 992 410 992 520C992 670 880 777 730 777C600 777 510 700 470 612C620 500 730 400 848 269Z';
  const MUZZLE = 'M172 648C150 665 140 690 141 712C190 860 380 1000 600 1000C720 1000 840 950 900 880C950 830 965 800 963 770C960 740 945 718 925 705C870 755 800 777 730 777C600 777 510 700 470 612L428 655C400 680 360 702 300 702C245 702 200 680 172 648Z';
  const HAT = 'M860 214C858 20 772 -196 574 -226C420 -248 322 -150 296 -30L402 6C424 -44 452 -66 486 -62C444 10 414 110 408 214Z';
  const TRIM = 'M414 232C540 172 724 170 852 226';
  const PAW = 'M-138 12C-146 -70 -76 -118 0 -118C82 -118 146 -66 142 12C140 66 100 92 56 86C28 114 -30 114 -52 86C-102 98 -136 66 -138 12Z';
  const TOES = 'M-46 74C-46 40 -36 10 -16 -10M56 78C52 46 60 16 80 -4';
  const LINE = 'stroke="#0b0a0d" stroke-width="20" stroke-linejoin="round" stroke-linecap="round"';

  const paw = (name, x, y) => `<g transform="translate(${x} ${y})"><g class="${name}"><path class="rim" d="${PAW}"/><path d="${PAW}" fill="#fff" ${LINE}/><path d="${TOES}" fill="none" ${LINE}/></g></g>`;

  // 嘴的上沿不动，下沿按张开程度 0–1 移动。
  const mouthPath = (open) => {
    const at = (closed, full) => Math.round(closed + (full - closed) * open);
    return `M328 826C480 858 700 842 900 750C${at(850, 872)} ${at(806, 862)} ${at(730, 762)} ${at(872, 986)} ${at(596, 580)} ${at(872, 985)}C${at(480, 460)} ${at(872, 980)} ${at(384, 380)} ${at(850, 910)} 328 826Z`;
  };

  const head = `
    <g class="cat-head">
      <g class="ear-l"><path class="rim" d="${EAR_L}"/></g>
      <g class="ear-r"><path class="rim" d="${EAR_R}"/></g>
      <path class="rim" d="${HEAD}"/>
      <g class="hat"><path class="rim" d="${HAT}"/><circle class="rim" cx="330" cy="14" r="82"/></g>
      <path class="whiskers" d="M40 592C75 598 100 620 120 640M28 648C70 645 100 660 125 675M37 712C70 698 100 700 130 706M1040 692C1080 670 1120 655 1165 656M1025 722C1070 705 1120 702 1163 709M1012 755C1060 745 1105 748 1145 767"/>
      <g class="ear-l"><path d="${EAR_L}" fill="#0b0a0d"/><path d="M34 44C120 145 200 235 262 330C205 385 165 445 142 508C96 370 58 205 34 44Z" fill="#ff8088"/></g>
      <g class="ear-r"><path d="${EAR_R}" fill="#0b0a0d"/><path d="M1228 88C1140 160 1055 275 993 403C1030 480 1046 550 1050 628C1130 480 1194 300 1228 88Z" fill="#ff8088"/><path d="M1008 128L1088 110L1040 180L1090 186L962 306L1000 222L950 228Z" fill="#3df5da"/></g>
      <path d="${HEAD}" fill="#0b0a0d"/>
      <path d="${MUZZLE}" fill="#fff"/>
      <clipPath id="catMouth"><path class="mouth" d="${mouthPath(1)}"/></clipPath>
      <path class="mouth" d="${mouthPath(1)}" fill="#ff5a1f"/>
      <g clip-path="url(#catMouth)">
        <path class="tongue" d="M500 962C510 900 592 860 690 862C728 864 760 876 782 892C730 948 668 976 580 976C550 976 522 970 500 962Z" fill="#ffa0a4"/>
        <path d="M776 806L838 781C830 810 816 836 797 858Z" fill="#fff" ${LINE}/>
      </g>
      <path class="mouth" d="${mouthPath(1)}" fill="none" ${LINE}/>
      <path class="grin" d="M286 744C254 752 250 790 285 810C300 818 315 823 328 826C480 858 700 842 900 750" fill="none" ${LINE}/>
      <path d="${HEAD}" fill="none" ${LINE}/>
      <path d="${EYE_L}" fill="#fff" ${LINE}/>
      <path d="${EYE_R}" fill="#fff" ${LINE}/>
      <g class="pupils" fill="#0b0a0d"><circle cx="388" cy="568" r="36"/><circle cx="856" cy="616" r="36"/></g>
      <g class="lids"><path d="${EYE_L}" fill="#0b0a0d"/><path d="${EYE_R}" fill="#0b0a0d"/><path class="lash" d="M205 560C250 630 330 640 392 590M600 640C670 720 810 710 890 610"/></g>
      <ellipse cx="446" cy="641" rx="36" ry="25" fill="#0b0a0d"/><ellipse cx="444" cy="633" rx="15" ry="6" fill="#fff"/>
      <g class="hat">
        <path d="${HAT}" fill="#e5332a" ${LINE}/>
        <path d="M486 -62C560 -52 612 -20 640 40" fill="none" stroke="#a31d1b" stroke-width="22" stroke-linecap="round"/>
        <path d="${TRIM}" fill="none" stroke="#0b0a0d" stroke-width="124" stroke-linecap="round"/>
        <path d="${TRIM}" fill="none" stroke="#fff7ea" stroke-width="86" stroke-linecap="round"/>
        <circle cx="330" cy="14" r="82" fill="#fff7ea" ${LINE}/>
      </g>
    </g>`;

  // 围巾跟着身体，头转动时不跟着转。
  const scarf = `
    <g class="scarf">
      <path class="rim" d="M318 958C470 1052 760 1052 884 938L912 1034C780 1146 440 1150 296 1050Z"/>
      <path d="M318 958C470 1052 760 1052 884 938L912 1034C780 1146 440 1150 296 1050Z" fill="#12805a" ${LINE}/>
      <path d="M430 1022L416 1108M560 1040L556 1128M700 1034L716 1118M812 992L842 1078" fill="none" stroke="#fff7ea" stroke-width="26"/>
    </g>`;
  const body = `<path class="rim" d="M330 1000C240 1090 205 1210 205 1420H1010C1010 1210 970 1090 880 1000Z"/><path d="M330 1000C240 1090 205 1210 205 1420H1010C1010 1210 970 1090 880 1000Z" fill="#0b0a0d"/><path d="M606 1050C450 1060 390 1220 392 1420H820C822 1220 760 1060 606 1050Z" fill="#fff"/>`;
  const bell = '<g class="scarf"><circle cx="604" cy="1128" r="56" fill="#ffe14d" stroke="#0b0a0d" stroke-width="20"/><path d="M560 1132H648M604 1140V1170" fill="none" stroke="#0b0a0d" stroke-width="16" stroke-linecap="round"/></g>';

  const art = `<defs><clipPath id="catLedge"><rect x="-600" y="-900" width="2600" height="2146"/></clipPath></defs>
    <g clip-path="url(#catLedge)"><g class="cat-lean"><g class="tail"><path class="tail-rim" d="M960 1290C1130 1290 1200 1190 1170 1090C1160 1050 1190 1020 1230 1036"/><path d="M960 1290C1130 1290 1200 1190 1170 1090C1160 1050 1190 1020 1230 1036"/></g>${body}${scarf}${head}${bell}</g></g>
    ${paw('paw-l', 330, 1262)}${paw('paw-r', 890, 1262)}
    <g class="zzz"><path d="M1130 -110H1240L1130 20H1240"/><path d="M1020 -10H1090L1020 74H1090"/></g>`;

  function make() {
    const holder = document.createElement('div');
    holder.innerHTML = `<svg class="cat festive" viewBox="-70 -330 1400 1700" data-mood="rest" aria-hidden="true">${art}</svg>`;
    return holder.firstElementChild;
  }

  function setMouth(cat, open) {
    const d = mouthPath(Math.min(1, Math.max(0, open)));
    for (const path of cat.querySelectorAll('.mouth')) path.setAttribute('d', d);
    cat.querySelector('.tongue').style.transform = `translateY(${Math.round((open - 1) * 110)}px)`;
  }

  // 你每打一个字，它就跟着拍一下爪子，左右轮流。
  let left = false;
  function patter(cat) {
    left = !left;
    cat.querySelector(left ? '.paw-l' : '.paw-r').animate(
      [{ transform: 'none' }, { transform: 'translateY(-74px) rotate(-6deg)' }, { transform: 'none' }],
      { duration: 150, easing: 'ease-out' },
    );
  }

  return { make, setMouth, patter };
})();
