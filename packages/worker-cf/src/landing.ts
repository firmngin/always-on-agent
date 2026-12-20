// Standalone copy of firmnginv1/components/dashboard/AlwaysOnAgentIllustration.vue.
// Keep both logos inline so a Worker needs no asset bindings or external requests.
import { APP_VERSION } from './runtime/version'

export const landingHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Firmngin · Always-On Agent</title>
<style>
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; align-content: center; font-family: system-ui, sans-serif; }
[hidden] { display: none !important; }
.landing-actions { display: flex; justify-content: center; margin-top: 20px; }
.landing-action { display: inline-flex; align-items: center; justify-content: center; min-height: 40px; padding: 0 18px; border-radius: 4px; background: var(--accent); color: #fff; font-size: 14px; font-weight: 600; line-height: 1; text-decoration: none; }
.landing-action:hover { filter: brightness(.9); }
.landing-foot { display: flex; flex-direction: column; align-items: center; gap: 5px; margin-top: 16px; text-align: center; }
.foot-name { color: var(--ink); font-weight: 600; font-size: 26px; letter-spacing: -0.4px; line-height: 1.2; }
.foot-link { color: var(--accent); font-size: 13px; text-decoration: underline; text-underline-offset: 3px; }
.foot-link:hover { filter: brightness(.85); }
.foot-version { color: var(--muted); font-size: 12px; }

:root {
  --surface: #fff;
  --line: #a3a3a3;
  --trace: #e5e5e5;
  --grid: #c8c8c8;
  --ink: #262626;
  --muted: #737373;
  --edge: #f0f0f0;
  --side: #e5e5e5;
  --accent: #5f4cfe;
  --code: #737373;
}
.always-on-scene {
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
}
.firmngin-mark { filter: invert(1); }
@media (prefers-color-scheme: dark) {
  body { background: #101010; }
  .firmngin-mark { filter: none; }
  .landing-action { color: #101010; }
  :root {
    --surface: #181818;
    --line: #737373;
    --trace: #333;
    --grid: #525252;
    --ink: #f5f5f5;
    --muted: #a3a3a3;
    --edge: #242424;
    --side: #303030;
    --accent: #a89cff;
    --code: #b0b0b0;
  }
}
.scene-svg { display: block; width: 100%; height: auto; }
.grid-line { stroke: var(--grid); stroke-width: .85; }
.surface, .screw { fill: var(--surface); stroke: var(--line); stroke-width: 1; stroke-linejoin: round; }
.edge, .socket { fill: var(--edge); stroke: var(--line); stroke-width: 1; stroke-linejoin: round; }
.side-dark { fill: var(--side); stroke: var(--line); stroke-width: 1; stroke-linejoin: round; }
.detail, .vent { stroke: var(--line); stroke-width: 1; stroke-linecap: round; }
.vent { stroke-width: .7; }
.trace, .cover-inset { stroke: var(--trace); stroke-width: 1; }
.circuit { stroke: var(--line); stroke-width: .7; opacity: .7; }
.chip { fill: #3c3c3c; stroke: #737373; stroke-width: 1; }
.shadow { fill: #000; opacity: .045; }
.pillar-outline { stroke: var(--line); stroke-width: 4; stroke-linecap: round; }
.pillar-core { stroke: var(--edge); stroke-width: 2; stroke-linecap: round; }
.clock-hand { stroke: var(--ink); stroke-width: 1.2; stroke-linecap: round; stroke-linejoin: round; }
.ink-fill { fill: var(--ink); }
.activity { fill: #ef4444; }
.ai-title { fill: var(--ink); font-size: 36px; font-family: inherit; font-weight: 500; letter-spacing: -1.7px; }
.code-line { stroke: var(--code); stroke-width: 1.4; stroke-linecap: round; stroke-dasharray: 100; stroke-dashoffset: 100; animation: code-write 6s steps(14, end) infinite; }
.code-line--worker:first-child { stroke: #f48120; }
.code-line--accent { stroke: var(--accent); }

@keyframes code-write {
  0%, 8% { stroke-dashoffset: 100; }
  28%, 84% { stroke-dashoffset: 0; }
  100% { stroke-dashoffset: 100; }
}
@media (prefers-reduced-motion: reduce) {
  .code-line { animation: none; stroke-dashoffset: 0; }
}
</style>
</head>
<body>
  <figure class="always-on-scene" aria-label="A schedule in your Cloudflare account triggers an AI agent that continues its conversation, while Firmngin keeps the loop alive.">
    <svg class="scene-svg" viewBox="60 90 680 343" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <pattern id="grid" width="36" height="36" patternUnits="userSpaceOnUse">
          <path d="M36 0H0V36" class="grid-line" />
        </pattern>
        <radialGradient id="fade">
          <stop offset="12%" stop-color="white" />
          <stop offset="100%" stop-color="black" />
        </radialGradient>
        <mask id="mask"><rect width="800" height="480" fill="url(#fade)" /></mask>

        <g id="board">
          <g transform="translate(0 210)">
            <path d="M-100 14L0-44L100 14L0 72Z" class="shadow" />
            <path d="M-100 0L0-58L100 0V10L0 68L-100 10Z" class="edge" />
            <path d="M0 58L100 0V10L0 68Z" class="side-dark" />
            <path d="M-100 0L0-58L100 0L0 58Z" class="surface" />
            <path d="M-87 0L0-50L87 0L0 50Z" class="trace" />
            <path d="M-76 15L-52 29M-70 12L-46 26M-64 9L-40 23" class="vent" />
            <circle cx="23" cy="50" r="2" class="activity" />
          </g>

          <g transform="matrix(.866 .5 -.866 .5 0 147)">
            <rect x="6" y="6" width="108" height="108" rx="3" class="edge" />
            <rect width="108" height="108" rx="3" class="surface" />
            <path d="M12 12H96V96H12Z" class="trace" />
            <path d="M18 37H31M18 47H31M18 57H31M77 37H90M77 47H90M77 57H90M38 17V30M48 17V30M58 17V30M38 77V91M48 77V91M58 77V91" class="circuit" />
            <rect x="30" y="30" width="48" height="48" rx="3" class="socket" />
            <rect x="37" y="37" width="34" height="34" rx="2" class="chip" />
            <path d="M18 87H29M78 87H91" class="detail" />
            <circle cx="8" cy="8" r="2" class="screw" />
            <circle cx="100" cy="8" r="2" class="screw" />
            <circle cx="8" cy="100" r="2" class="screw" />
            <circle cx="100" cy="100" r="2" class="screw" />
          </g>

          <g transform="translate(0 120)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>
          <g transform="translate(79.672 166)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>
          <g transform="translate(-79.672 166)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>
          <g transform="translate(0 212)">
            <path d="M0 0V35" class="pillar-outline" />
            <path d="M0 0V35" class="pillar-core" />
            <ellipse cy="35" rx="2.4" ry="1.4" class="screw" />
          </g>

          <g transform="matrix(.866 .5 -.866 .5 0 112)">
            <rect x="5" y="5" width="108" height="108" rx="3" class="edge" />
            <rect width="108" height="108" rx="3" class="surface" />
            <path d="M10 10H98V98H10Z" class="cover-inset" />
            <circle cx="8" cy="8" r="2" class="screw" />
            <circle cx="100" cy="8" r="2" class="screw" />
            <circle cx="8" cy="100" r="2" class="screw" />
            <circle cx="100" cy="100" r="2" class="screw" />
          </g>
        </g>
      </defs>

      <g mask="url(#mask)" opacity=".65">
        <g transform="matrix(.866 .5 -.866 .5 400 -120)">
          <rect x="-200" y="-200" width="1000" height="1000" fill="url(#grid)" />
        </g>
      </g>

      <g transform="translate(215 0)">
        <use href="#board" />
        <g transform="matrix(.866 .5 -.866 .5 0 112)">
          <svg x="20" y="25" width="68" height="32" viewBox="264 0 248 114">
            <image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAACtCAYAAADGZcfjAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAACAKADAAQAAAABAAAArQAAAADOh0+pAAAsHUlEQVR4Ae2dCZwU5Zn/3+oeYAZUFFAQVBTPeIAcivcV/W/UGANe8Uiy8U42MZo1ajygQY1Z3TUbszFeG49F4wGYaDw2RkHUBDV4RE288T4WAeWaYWa66/97Rlrbnqru9637+L2fzzPd/dbzPse3aqreeuutKkuxkAAJkAAJ5J6AfYXq175ErW8ptZVlqR0qthqlLDWyoNRGtlIbAND6kFYXUItQvwLytrLVW2i3EN9fKVrqbx0t6p11zlWLXdqxOkYCWNcsJEACJEACeSTQUVL742C9Pw7w+yD/bSADQ+AA8+pddCr+is85tqXubrugp4MQgiuaNCHADoAJLeqSAAmQQIoJrCyp4TgrPwJH5CORxm4xptIF37dYtrqln1IPWSXVHWMsuXXNDkBuVz0TJwESyAuBjunqVAzNn4QD/7ik5YyD0Me2rf5YUeqyAaWeUYKkhZjZeNgByOyqZWIkQAJ5JrC6pLbHQfU8DPF/I0UcPsJBaXo/W12PUQGZU8ASIgF2AEKES9MkQAIkEDWB9ulqb5ztXwy/u0ftO0B/nRit+HWbrc5nRyBAqnWm2AGoA8KfJEACJJBGAqtKajdMtPsNYt86jfG7xYyOwC/b+qkLrHPUJ246rPdGgB0Ab9zYigRIgAQSQUAm9hUsdQOCOSARAYUTRBl3D5zbf4q6NBzz+bTKDkA+1zuzJgESyACBjmnqcpwhn5GBVHRTWIzLG5PbSmqebgPquRNgB8CdDZeQAAmQQCIJtJfUHpjcdxuCG57IAEMOCpc6ZrZOUUeE7Cbz5tkByPwqZoIkQAJZIrBqmvov7Lj/JUs5ecxlFdp9rW2qetBj+9w3Ywcg95sAAZAACaSBwPKfqvVbutSjiHWrNMQbVYx4mNClrSV1dlT+suSHHYAsrU3mQgIkkEkCq6epQ3FP/+8ymVwASeFAtqDf2mpP60eqPQBzuTGB9zywkAAJkAAJJJUA7us/nwf/xmsHEyHHdyxXb+HdBqMaa3JpLQGOANTS4HcSIAESSBCB9mnqVoRzVIJCSn4oltqrbYp6JPmBxh8hRwDiXweMgARIgAR6EcCZ/wOo5MG/F5kmFbaah4ciTW6ixcUgwA4ANwMSIAESSBgBnPk/ivvd909YWKkJB7cJzsILkE5OTcAxBcpLADGBp1sSIAEScCKAg/881O/ptIx1hgQs9W1cDrjJsFVu1NkByM2qZqIkQAJJJ4CDv1y73iPpcaYpvoqtJuE1w7yDwmGl8RKAAxRWkQAJkEDUBHDwvwU+efAPGDzek3CnvCgpYLOZMMcOQCZWI5MgARJIMwE80/9niP/oNOeQ5NgxJ+CxVRepEUmOMY7Y2AGIgzp9kgAJkMAaAni072G4j51Psgt5i7DK6nH7dlUM2U2qzLMDkKrVxWBJgASyRKDjQrUlJmLNzFJOCc5lRMeL6v4Exxd5aOwARI6cDkmABEjgUwJ2ha+1jXRbwK2Vq6arMyP1mWBn7AAkeOUwNBIggewSwCt9r0d2w7KbYTIzw8uDLls5XY1NZnTRRsUOQLS86Y0ESIAEFJ5Zf5Cy1D8TRTwECra6Nx7PyfLKDkCy1gejIQESyAEB21Kzc5BmklMchk7Yz5McYBSxsQMQBWX6IAESIIE1BHC//3X42o9A4iWATtjpq0tq23ijiNc7OwDx8qd3EiCBHBHAAWc00j0hRyknOlV0AmYkOsCQg2MHIGTANE8CJEACVQIVq+dpf9Wf/IyZAJ6/MBbPYZgUcxixuWcHIDb0dEwCJJAnArjm/FXku12eck5DrngOw6/TEGcYMbIDEAZV2iQBEiCBOgIYbv5FXRV/JoPAUDwb4PRkhBJtFOwARMub3kiABHJIAC+jORxpj8ph6qlIGc8GuDgVgQYcJDsAAQOlORIgARKoJ4CX0VxeX8ffiSLQv326OjFREUUQTEsEPuiCBEiABBJNAE/l2wND9LvjTHA0HtCzOYKVJ/Sti+vDNiaK4UO9hb8fWhX1DCbyPVXuo/609rlqkU5SuO1vX+htrKNLnRgJ2GoKvMstmrkpsmGzkAAJkECuCNgltVZHQX1D2erbSHwPj8m/jw7DbeWCmjFgilrgZgNnlnPgZx+35axPDgGszwNbS/l5YRA7AMnZ9hgJCZBAyASW/VQN7tOpLsXZvBz4g3w17IuweWHblC/e5ifvoMdraN8JOS2aD4qApf6EdXhAUOaSbocdgKSvIcZHAiTgmwDO+Pt3KPUfOEif6ttYYwMLsVP9QetUdY+o4dLCxfB5buMmXJokAq2tah3rbLU8STGFFQsnAYZFlnZJgAQSQWBlSX29w1KLIzj4S76bYc7AHzqmqzvlByb/fVc+WdJDoL1DnZyeaP1FyhEAf/zYmgRIIMEEcAZ+Mw78x8QUIgYdVGtMvunWO4GX2qaqbbw3T09LdgDSs64YKQmQgCYB+wrVr2OpehLqO2g2oRoJfE6goEa1XaAWfl6RzW+8BJDN9cqsSCC3BJaW1Lo4+L8HADz453Yr8Jc4bveUxzZnvrADkPlVzARJID8EMNmvtdVS/0DGg/KTNTMNmgDmceTiBUHsAAS95dAeCZBAbAQw2e8pOJeH+LCQgB8Ce/tpnJa27ACkZU0xThIggYYEMOHvf6DwpYZKXEgCegQKq0t4KmTGCzsAGV/BTI8E8kAAb3M7ErP9j8tDrswxGgJlK/sPBGIHIJptiV5IgARCIoDr/i14hOtNIZmn2ZwSKFiqPeup82VAWV/DzI8EMk4AN9tfjRT7ZTxNphcxAbvw6dMcndziDVGf3UKPhz1hzmA6y2dJpDN8Rk0CJJBnAisuVkOL3eqDPDNg7qEQeB4PA/rCbaT27eMHVgpqrm3ZI+GxUuNVvmP+qVqCjsF7trJfKViFl/DWyL+1LFKPW6cs6KrRTdRXjgAkanUwGBIgARMCOPhfYqJPXRLQJHB5vV53UZ2Jk/0d6+urvzEMsDHGBcZYyjoQnQCFy1KqPESp7lnjPsLPeXgu9H3FgppjTVrwWrVN3J8cAYh7DdA/CZCAJwL21apPxweq01NjNiIBdwLdrbYaaJXUqlqVrlnj/o4DZgB3mVgLbUvd2WIXfmUd9uTrtT6i/s4OQNTE6Y8ESCAQAu3T1EkwdE0gxmiEBNYQwEHxDrzN8chaIDL8Xy7aH9fWBfT9LYwUXFboZ/3GOmTBFzocAdlvaIZ3ATTEw4UkQAIJJvCdBMfG0FJKoGKrXsP/5ULloJDS2QSjAb8sd9qLu2eOu8a+e3z/kPw4mmUHwBELK0mABJJMwL5ctSG+iUmOkbGlksD7/Utqfu/IC0f1rgu0phXzB05CR2BlT0fg9l0jeZQ1OwCBrkMaIwESiIJAxzK1E/xw/xUF7Hz56HVJqeeWP8veIzIM0hEorl7UNXvcRWH75D9Q2IRpnwRIIHgCBRXdDjn46GkxoQTKtrqqPrSuWRNk5v/g+vqQfxcwN+A83EGwtGvW2P3D8sUOQFhkaZcESCA8AhU1JjzjtJxTAvPXKvV+poRlVQ6Pkce6uK3wge5Z468LIwZ2AMKgSpskQALhErCUPIyFhQQCI4AzbsdnSuCugGMDc+LZkH2CjAasnjlmO88mHBqyA+AAhVUkQAKJJ7Be4iNkgGki0NVaUnfVB2zP3lmG/pPS2Vy3aBWfx2jAifVxev3NDoBXcmxHAiQQJ4G14nRO35kj4DjEXra7D0lepva13bPGXhlEXOwABEGRNkiABKImgAetspBAMATw3P5rnS3ZRzjXx11rfReXBP7gNwp2APwSZHsSIAESIIE0E3huwBT1dH0C9tXj+yhl7VVfn6DfB6MT8KSfeNgB8EOPbUmABOIisCQux/SbLQKY/HeWU0ad61tboz7pl5om4HLA407x69SxA6BDiTokQALJImCpD5MVEKNJKYEXMfnvfqfYW+zK7k71yauzdsZIgMPTC5tHyg5Ac0bUIAESSBgBPJ3tpYSFxHDSSMBSp7qFXbHtbd2WJbB+YvfM8b8zjYsdAFNi1CcBEoidgGWpP8ceBANINwFb3dI2RT3sloRlWRu4LUtkvWUf2jV7rOOzDNziZQfAjQzrSYAEEkegvaQ2WVlSExBYa+KCY0BpItCODeibDQO21cCGyxO40LKtc7pn73iobmgtuorUIwESIIGoCCwrqSF9LbVrRakD8CS28fArB/2+4r/nrIU3AQoKFo8E8MrfvaySwubVoFjqkwZLk7vILvzOnj16qDX5b//XLEh2AJoR4nISIIFICMjZPY7u31K2klevbi/HeBz8WUggUALYpr4/oKT+2tyovSKtW2DFbnkA+Y1pliMvATQjxOUkQAKhElg1TR0BeRZH+zdx8L8QzrYP1SGN55YAOpW/aJ2qfqUDAC/heUFHL4k6yHN016xx/9YsNnawmxHichIggVAI4KD/r9gByT3Y6ZpsFQoNGg2dgK1mtJWaXPevCWL17AnbF+3KczVVqftaVN0bW4f97R23wNkBcCPDehIggVAItE9Xx+BM/2oYT/pDVkLJn0ZjIGCrm3Dw/7apZ9xfL9fR1zdtlxR9TAp8pnj4grFu8fASgBsZ1pMACQRKoP0iNbJ9mpqPg//NMMyDf6B0aawBgfO9HPzFnq2s3zSwm/hFtmXviCcFHu4WKDsAbmRYTwIkEBiBjmnqB6qs3oDBiYEZpSESaEwAxz91aNtUdXFjNfelLX3VdCyV+agpLtYNbsGzA+BGhvUkQAKBEMCQ/33Yg14RiDEaIQE9Ai9WWtSI1pK6S0/dWcs6ZMEqHP9Pcl6amtoB5Znjf+gULecAOFFhHQmQgG8CeGDP8IKl5G1lw30bowES0CSAzuZZ/aeqyzTVtdQwjI7XBVsnaiknUsleUpz89BA8QfMLoxkcAUjkymJQJJBuAh0ltRUO/m8gCx78070q0xO9rW7FA35GBH3wFwAthz0towAydyWlxRpUnj32uPrgOQJQT4S/SYAEfBFYPV1thx3xszBS9GWIjUlAgwAOYnfgvPZcDPe/qqHuSwVD6d/FxIIrfRmJr/HbLYc9tUmte3YAamnwOwmQgC8CcuZvW+pFGOG+xRdJNm5C4CWMZV9bttX/rF1STR9528SW0WL77vFDyqvxwCrLdn2ToJHBCJUrBTWh76SnFlRd8p+0SoKfJEACvggsL6kNWiy1EEb6+zLExnkg4PYcfjkmybLVkOrxqRMH+zcxo38+HhX9yOo+6p51f6KWxg3JnrNPS3npxwcru/B1xLcLgt0YMcll9X5rPuMO0cn/rRgFOLq6oAq4+pufJEACJOCJAO7xfx0NN/PUOJuNOpGW2z62HcvkZTNuy1di2XJIr4IGeL4LltlKdHoXPMMWyxZjwQp8OtkvoPZDLG/HZ+/ln7Z5D0u6ehtfU1NR8nS5Cg53vdujHkfBJQ3alrv6uB/AK12qvLa03xa2/64sq6S6XW0lbIF0CtTSJYPAvW+nbQ0sFArrIES818raSNlWG1bMBrg8JpPx+kNnBNYkOgvWetBZF594QaEtT8XseelVSKmtKLYtG2Id9Kp0sBxXXkh+aZYESCCrBHDwvxW5yUt8Ml9wxPvYttUhrRuqx9X72I1v6LAfRX2aDlyZX2kpShDblqXuOKKgWl4aXLaL1+MwfVCg4Rfsg1omPX2f2HTqvQXqi8ZIgASyTQAH/2OR4YxsZ/l5dkVL7dh3Ss8kx88r+Y0EQiDQM9+g05Y5DkEeqz+7DMDbAENYaTRJAnkhYP9MDUSuuTn4I9fOPmupl/OyfplnvAS6uu2RiCDIg78kNLmaVdCGq3b5SQIkkAMCeMrfPRgED3aIMuncbHVDuY86BzvPQv8tMQN9ac/Er15RW6c0uIbeS5sVJPApAfvq8X3Ueqp/d0tlW0z2uBu1g4NmU1T2ptZhT7/JDkDQZGmPBHJCoL2k9sG5yZycpOuWpkxQc9uPymx2twls0kYm8X3k0l6WL4FlmezX2/6nE/0WYdlKLO29XNpYmKGAEQuX9phHqN7H7PXe8X1qW56j/ybaO44S2wW1GhPZPrDKDr6LyqpYalVrt1qkBjgsh1FEXcbcibJ8dSwnq27YR3jpKfbtRxTV0tcLePRVH9Vd7qvKxWFdqrKWZRcGWUV7/TWTAEdgo8CkwJ4HZGGuoxqI78NQ1w+fI/Bbnp3RAhHuqAqnoGPxPbwl8NehOQgnbFolARJICgHO+k/KmkhtHHKXgdMxCMd+tQxHf7lTQu5meB5aD5WL6u61zuu5eyH2hDtnjx1TrKgv25a1Mw6mW6O3JK8Mlsthcgtgn9gDbB7AHbgd8Egn+M2bUoMESCDXBPB2vwOxg7431xCYfBwE/ozRhdMGTFELonbeeee48QVbnY5xCbmGnvZnXbyGDsAW7ABEvRXRHwlkgADO/p9DGttnIBWmkEICuH5xV9s2arJ1ZIPLCAHl1T173Ek46J8Fc1sEZDIJZlYWV3YPZQcgCauCMZBAigisnK52wpnQEykKmaFmk8D7dlHt1P989W4Y6XXPGn8MHszzC9geEob9uG0Wy9ZImWzAQgIkQALaBIq2+nGqZmdpZ0bFlBHYEJMQX7cvV+taP+qZLxBI+PbMHbesWIXf2soeH4jBhBrptsobOc7wTGi8DIsESCABBHDwPyIBYTAEEhACfTuWB3cnSnn2uDPKVuFlbOOZPvgLOKtQ3JQdACHBQgIkoEVgVUkdrqVIJRKIjsBEzEk5wY87eYZ/96xxD+ExvJf7sZOmtrjVYjg7AGlaY4yVBGImUCioz94kFnModE8CtQQ8H7jt28eMKC9Z9haM7VtrMOvfK3ZlEDsAWV/LzI8EAiIgLymB7B6QOZohgSAJrNNRUl8xNdg5c8LYcrG4EO02NG2bdn1LFdZiByDta5Hxk0BEBFZPU5vB1dCI3NENCRgRwK2BmLWvX+TgX7Aq8jyBNDy4Rz8xTU3brti8C0ATFtVIIO8EsIPdNe8MmH+iCeylG509a/RGZVV5Slc/q3ocAcjqmmVeJBAwAcyMZgcgYKY0FyiBQfZlePtAk4JX7PYvq5ZnmqjlYjE7ALlYzUySBPwTwFPD+OQ//xhpITwCA1auVPKCnYalslo9BoXBDZVysNCyChYvAeRgRTNFEgiIwDYB2aEZEgiDQAGv0mttZLg8a9xUPOBnx0Y6eVmGly0u5ghAXtY28yQB/wQ4AdA/Q1oIj0BXd9+eVyw7elg9c9xoXMYqOS7MZ+Un7ADkc8UzaxIgARLIGoH2tVrVCrekCpa6zW1ZHusxEvIOOwB5XPPMmQQMCdil1L/+1DBjqqeQwGK3dwJ0zx77Lcxh4SWsmpVaUYXX2QGoAcKvJEACLgTWwQtRWUggyQRs9aRreLZ1oeuynC7oU+7+kB2AnK58pk0CJEACmSJgqfud8umePW4y6jdxWpbjuqVKdS9iByDHWwBTJwFtAssURlBZSCC5BFpb1Uyn6Cxbne9Un+c6/DO/ZR35Qic7AHneCpg7CWgSsEpqlaYq1UggDgKvWmer5fWO7d+PHY5rV2Pr6/P+G0zmCwN2APK+JTB/EiABEkg5AZzl3+WUQne3+r5TPeusecKAHQBuCSRAAroE3tRVpB4JREmgrNRv6/3J2ystZZ1UX8/fShXLHT0dJnYAuDWQAAloEcDeVN6cxkICiSKA69kf91eq14t9umaPm4hAhyQq2GQE8xGu//c8L4GPAk7GCmEUJJB4Ap0t6uQ+XT0vW9kYwVYSHzADzDoBmZi6AjeoHoM5Kr22xz4tbS+Uu9sfxVssBxXs3suzDqd3fhaulNirirb1rd7LWEMCJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACJEACeSJgBZys2BsB6bPGrvxeBvlozW9+RE9gMFwOhNhrXJfx+S5EPllIgARIgARySsBvB2AHcJsE2RuyC6Q/xK28hwV/gfwRci/kHUhU5Wg46tRwVoTOM5CXNXSTqDIMQX0VcgBkd4h0xtxKBxbMhzwMuQvyNKTaScDX0ItsKwdBdHwWoPcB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" width="512" height="173" />
          </svg>
          <g transform="translate(19 69)">
            <path d="M0 0H7M11 0H23M27 0H38" transform="translate(0 0)" pathLength="100" class="code-line code-line--worker" style="animation-delay: 0s" />
            <path d="M4 0H12M16 0H27" transform="translate(0 8)" pathLength="100" class="code-line code-line--worker" style="animation-delay: 0.28s" />
            <path d="M4 0H10M14 0H24M28 0H34" transform="translate(0 16)" pathLength="100" class="code-line code-line--worker" style="animation-delay: 0.56s" />
          </g>
          <circle cx="79" cy="76" r="12" class="socket" />
          <circle cx="79" cy="76" r="8.5" class="surface" />
          <path d="M79 70V76L83 79" class="clock-hand" />
          <circle cx="79" cy="76" r="1" class="ink-fill" />
        </g>
      </g>
      <g transform="translate(585 0)">
        <use href="#board" />
        <g transform="matrix(.866 .5 -.866 .5 0 112)">
          <text x="19" y="62" class="ai-title">AI</text>
          <g transform="translate(67 32)">
            <path d="M0 0H6M10 0H21" transform="translate(0 0)" pathLength="100" class="code-line" style="animation-delay: 1.1s" />
            <path d="M3 0H9M13 0H21" transform="translate(0 9)" pathLength="100" class="code-line" style="animation-delay: 1.38s" />
            <path d="M3 0H12" transform="translate(0 18)" pathLength="100" class="code-line" style="animation-delay: 1.66s" />
          </g>
          <path d="M19 78H31M36 78H57M62 78H88" pathLength="100" class="code-line code-line--accent" style="animation-delay: 1.94s" />
          <path d="M19 86H28M33 86H49M56 86H72" pathLength="100" class="code-line" style="animation-delay: 2.22s" />
          <circle cx="87" cy="87" r="2.2" class="activity" />
        </g>
      </g>
      <g transform="translate(400 134)">
        <use href="#board" />
        <g transform="matrix(.866 .5 -.866 .5 0 112)">
          <svg x="33" y="23" width="42" height="39" viewBox="0 0 370 346">
            <image href="data:image/png;base64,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" width="370" height="346" class="firmngin-mark" />
          </svg>
          <g transform="translate(19 78)">
            <path d="M0 0H7M11 0H23M27 0H38" pathLength="100" class="code-line code-line--accent" style="animation-delay: 2.5s" />
            <path d="M4 9H12M16 9H27" pathLength="100" class="code-line" style="animation-delay: 2.78s" />
          </g>
          <circle cx="87" cy="87" r="2.2" class="activity" />
        </g>
      </g>
    </svg>
  </figure>
  <div class="landing-actions" id="landing-actions" hidden>
    <a class="landing-action" id="landing-auth" href="/login" hidden>Sign in with Firmngin</a>
    <a class="landing-action" id="landing-chat" href="/chats" hidden>Open Chat</a>
  </div>
  <footer class="landing-foot">
    <span class="foot-name">Firmngin Always-On Agent</span>
    <a class="foot-link" id="landing-analytics" href="/ui/analytics" hidden>Analytics</a>
    <a class="foot-link" href="https://firmngin.dev" target="_blank" rel="noopener noreferrer">firmngin.dev</a>
    <span class="foot-version">v${APP_VERSION}</span>
  </footer>
  <script>
  (function () {
    function signedIn() {
      try {
        var raw = localStorage.getItem('auth');
        if (!raw) return false;
        var session = JSON.parse(raw);
        return Boolean(session && (session.accessToken || session.refreshToken));
      } catch (error) {
        return false;
      }
    }
    function render() {
      var actions = document.getElementById('landing-actions');
      var auth = document.getElementById('landing-auth');
      var chat = document.getElementById('landing-chat');
      if (!actions || !auth || !chat) return;
      var authenticated = signedIn();
      auth.hidden = authenticated;
      chat.hidden = !authenticated;
      actions.hidden = false;
    }
    // Only the self-hosted container serves the chat UI: on a Cloudflare Worker
    // /ui/config is 404, so the buttons stay hidden there.
    fetch('/ui/config', { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (config) {
        if (!config || typeof config !== 'object' || typeof config.dashboard_url !== 'string') return;
        render();
        var analytics = document.getElementById('landing-analytics');
        if (analytics && typeof config.analytics_url === 'string' && config.analytics_url) {
          analytics.href = config.analytics_url;
          analytics.hidden = false;
        }
        window.addEventListener('pageshow', render);
        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState === 'visible') render();
        });
      })
      .catch(function () {});
  })();
  </script>
</body>
</html>`
