import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';

type SlotMeta = {
  label: string;
  ratio: string;
};

type KitCase = {
  id: string;
  labelZh: string;
  labelKo: string;
  labelEn: string;
  sourceLabelOverride?: string;
  srcImg: string;
  video?: string;
  videoPoster?: string;
  reelImg?: string;
  pdpImg?: string;
  pdpVideo?: string;
  pdpPoster?: string;
  bannerImg: string;
  feedImg: string;
  shelfImg: string;
  infoImg: string;
  slotMeta?: readonly [SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta];
};

const AUTO_CYCLE_MS = 4500;

const KIT_CASES: readonly KitCase[] = [
  {
    id: 'white-musk',
    labelZh: '白麝香润肤露',
    labelKo: '화이트 머스크 로션',
    labelEn: 'White Musk Lotion',
    srcImg: 'https://r.open-design.ai/files/c6ba101667ecc0f75a8dcd8568773618f5b30fac7536af08d16d395a526a0d9d',
    video: 'https://r.open-design.ai/files/9d70757528dd83b868907987963402b525439c9646b38469e94d6736f0a87abb',
    pdpImg: 'https://r.open-design.ai/files/cd7627effb0c1874bb3e355a6a9f0c451ede4ab1e9ff6669e8b4c677cdcd0bb2',
    bannerImg: 'https://r.open-design.ai/files/d36859c025b4db008b34e681f2b6c9aa076dcc01cc50e41bb1e154f58ca4c019',
    feedImg: 'https://r.open-design.ai/files/a156f98b230c287bedd60167f6c55063264c6270f10f56ecc2044935ee320cfa',
    shelfImg: 'https://r.open-design.ai/files/ba1a89bea53b90fe4890116d19e699db56174193f79b6f0a3346b661370fa197',
    infoImg: 'https://r.open-design.ai/files/b3cb7444586b154013625c0ed2923b3c4f11fe2522120eccd7d0a76bbcb91620',
  },
  {
    id: 'bo-h100',
    labelZh: 'B&O H100 旗舰耳机',
    labelKo: 'B&O Beoplay H100',
    labelEn: 'Beoplay H100',
    srcImg: 'https://r.open-design.ai/files/b67e8dd1dbaeaad2f636df5bd7fbfa1327c8bd5f1769686150e02d7e857a74e9',
    reelImg: 'https://r.open-design.ai/files/fbbc5a2b27afa91835feb60b0f2a797f5f4748ff967162cfe6b7c5466fec24db',
    pdpVideo: 'https://r.open-design.ai/files/6c585ba6d85bb0995d8c9f41f573cf70bbea9bcfa6021656b79c25d148812f42',
    pdpPoster: 'https://r.open-design.ai/files/f4aa8703dae041d8c7dccd35d8ec72742251a55beecc0c54475c25f54d28e4cb',
    bannerImg: 'https://r.open-design.ai/files/dbf4708c8ecae2f6d36285f3e08389bf4601cf45e790fc6088fe4114179d5f67',
    feedImg: 'https://r.open-design.ai/files/a586bb7edb08ce54eb5bffdcb4b0dbc5df2d61996fdbd358ef29af5f134dda81',
    shelfImg: 'https://r.open-design.ai/files/f592b2b5ae07bb9ed119dac85f216daa459743e9708827a76e989388ccb428a9',
    infoImg: 'https://r.open-design.ai/files/78d7c2b6d68f88416032b1f2b7df480d5e35d070c333d877c878afb4681f246a',
  },
  {
    id: 'atelier-nom-jacket',
    labelZh: '拼领工装夹克',
    labelKo: '코듀로이 초어 재킷',
    labelEn: 'Chore 04 Jacket',
    srcImg: 'https://r.open-design.ai/files/a0e1da604911287b2dc6fe4575a95ab61d94a10c8f2e4ad72faa149ff44e0a06',
    video: 'https://r.open-design.ai/files/a3d1f362f032be7d2bd185399fab97e8873f19901779f48387a99062f6065d74',
    videoPoster: 'https://r.open-design.ai/files/3f658a6a473efb7d97f66a3c1f830b1b91874d671bfb9806f5110d9e1aafd4d8',
    pdpImg: 'https://r.open-design.ai/files/30a1b9d475e531a552eb901d4eca9754b41a8a2627d2a98eb37b3fe2d539570c',
    bannerImg: 'https://r.open-design.ai/files/f4e55f83b35c9fca300931f1255e749697342214ed9f151a5b941e356d77507f',
    feedImg: 'https://r.open-design.ai/files/cc4de617fc146e445be58e9376d4ac2fcdfdfb522c3dcde179e85cf175a24fb7',
    shelfImg: 'https://r.open-design.ai/files/98737f43148dea557e1b3f861c153e41782a0afc4282b746be267fa660c951e2',
    infoImg: 'https://r.open-design.ai/files/99cfd328573844b942b41e679645ac66e336f324253471f4ec9bab396ebf6a5e',
  },
];

export function AdsHeroKitStage({
  active = true,
  onActiveCaseChange,
}: {
  active?: boolean;
  onActiveCaseChange?: (caseId: string) => void;
}) {
  const { locale } = useI18n();
  const normalized = locale.toLowerCase();
  const isZh = normalized.startsWith('zh');
  const isKo = normalized.startsWith('ko');
  const pick = (zh: string, ko: string, en: string) => (isZh ? zh : isKo ? ko : en);

  const [caseIdx, setCaseIdx] = useState(0);
  const [introExpanded, setIntroExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dockHovered, setDockHovered] = useState(false);
  const [fading, setFading] = useState(false);
  const stageBlockRef = useRef<HTMLDivElement | null>(null);
  const activeProgRef = useRef<HTMLElement | null>(null);
  const fadeTimerRef = useRef<number | null>(null);

  const expanded = introExpanded || hovered || pinned;
  const activeCase = KIT_CASES[caseIdx] ?? KIT_CASES[0];

  useEffect(() => {
    onActiveCaseChange?.(activeCase.id);
  }, [activeCase.id, onActiveCaseChange]);

  // Auto-unfold smoothly whenever entering / switching into Ads Studio
  useEffect(() => {
    if (!active) {
      setIntroExpanded(false);
      setHovered(false);
      setPinned(false);
      return;
    }
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(
      () => {
        setIntroExpanded(true);
      },
      reducedMotion ? 0 : 220,
    );
    return () => window.clearTimeout(timer);
  }, [active]);

  // Once the user takes an active action (pointer outside stage, scroll, typing), hand control back to hover
  useEffect(() => {
    if (!introExpanded) return;
    const releaseIntro = () => setIntroExpanded(false);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && stageBlockRef.current?.contains(target)) return;
      releaseIntro();
    };
    const onKeyDown = () => releaseIntro();
    const onScroll = () => releaseIntro();

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('wheel', onScroll, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('wheel', onScroll);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [introExpanded]);

  const defaultSlotMeta: readonly [SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta] = [
    { label: pick('TikTok 短片', 'TikTok 쇼츠', 'TikTok Reel'), ratio: '9:16' },
    { label: pick('独立站商详页', '자사몰 상세페이지', 'Storefront PDP'), ratio: '16:9' },
    { label: pick('X / 邮件横幅', 'X / 메일 배너', 'X / Email Banner'), ratio: '1.91:1' },
    { label: pick('IG / Meta 信息流', 'IG / Meta 피드', 'IG / Meta Feed'), ratio: '4:5' },
    { label: pick('电商主图', '이커머스 대표컷', 'Shelf Main Shot'), ratio: '1:1' },
    { label: pick('卖点信息图', '셀링포인트 카드', 'Feature Callout'), ratio: '1:1' },
  ];
  const apparelSlotMeta: readonly [SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta] = [
    { label: pick('UGC 试穿短片', 'UGC 피팅 릴스', 'UGC Try-on Reel'), ratio: '9:16' },
    { label: pick('独立站商详页', '자사몰 상세페이지', 'Storefront PDP'), ratio: '16:9' },
    { label: pick('品牌宣传横幅', '캠페인 배너', 'Campaign Banner'), ratio: '21:9' },
    { label: pick('IG 上身街拍', 'IG 착장 피드', 'IG Lookbook Feed'), ratio: '4:5' },
    { label: pick('电商棚拍主图', '스튜디오 대표컷', 'Studio Main Shot'), ratio: '1:1' },
    { label: pick('面料工艺卖点', '소재 디테일 카드', 'Craft Callout'), ratio: '1:1' },
  ];
  const techSlotMeta: readonly [SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta, SlotMeta] = [
    { label: pick('移动端专题页', '모바일 랜딩', 'Mobile Page'), ratio: '9:16' },
    { label: pick('旗舰大片', '런치 필름', 'Launch Film'), ratio: '16:9' },
    { label: pick('品牌横幅', '에디토리얼 배너', 'Editorial Banner'), ratio: '21:9' },
    { label: pick('IG 旗舰海报', 'IG 플래그십 광고', 'IG Feed · Ad'), ratio: '4:5' },
    { label: pick('电商主图', '프로덕트 컷', 'Product Ad'), ratio: '1:1' },
    { label: pick('声学规格卡', '어쿠스틱 스펙', 'Acoustic Specs'), ratio: '1:1' },
  ];
  const slotMeta =
    activeCase.slotMeta ??
    (activeCase.id === 'atelier-nom-jacket'
      ? apparelSlotMeta
      : activeCase.id === 'bo-h100'
        ? techSlotMeta
        : defaultSlotMeta);

  useEffect(() => {
    if (!pinned) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false);
        setHovered(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pinned]);

  const transitionToCase = useCallback((nextIdx: number) => {
    const safeIdx = (nextIdx + KIT_CASES.length) % KIT_CASES.length;
    if (fadeTimerRef.current !== null) {
      window.clearTimeout(fadeTimerRef.current);
    }
    setFading(true);
    fadeTimerRef.current = window.setTimeout(() => {
      setCaseIdx(safeIdx);
      setFading(false);
      fadeTimerRef.current = null;
    }, 115);
  }, []);

  useEffect(() => {
    return () => {
      if (fadeTimerRef.current !== null) {
        window.clearTimeout(fadeTimerRef.current);
      }
    };
  }, []);

  // Quiet auto-cycle while stacked; pauses immediately when expanded or hovering thumbnails
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    if (expanded || dockHovered) {
      if (activeProgRef.current) activeProgRef.current.style.width = '0%';
      return;
    }

    let rafId = 0;
    let startTime = performance.now();

    const tick = (now: number) => {
      if (document.hidden) {
        startTime = now;
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      const pct = Math.min(100, ((now - startTime) / AUTO_CYCLE_MS) * 100);
      if (activeProgRef.current) {
        activeProgRef.current.style.width = `${pct}%`;
      }
      if (pct >= 100) {
        transitionToCase(caseIdx + 1);
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [caseIdx, expanded, dockHovered, transitionToCase]);

  const handleEnter = () => {
    // Seamless handoff: entering the stage transfers expansion from intro state to hover state
    setIntroExpanded(false);
    setHovered(true);
  };
  const handleLeave = () => {
    setIntroExpanded(false);
    setHovered(false);
  };
  const handlePinFromMaterial = () => {
    setIntroExpanded(false);
    setPinned(true);
  };
  const handleCollapsePinned = () => {
    setIntroExpanded(false);
    setPinned(false);
    setHovered(false);
  };

  return (
    <div ref={stageBlockRef} className="om-kit-stage-block">
      <div className="om-kit-stage-scaler">
        <div
          className="om-kit-stage"
          data-phase={expanded ? 'expanded' : 'stacked'}
          data-pinned={pinned ? 'true' : undefined}
          role="region"
          aria-label={pick('6 件全渠道广告 Kit 展示', '6종 전채널 광고 키트 쇼케이스', '6-piece full-channel ad kit showcase')}
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
        >
          <div className={`om-kit-inner${fading ? ' is-fading' : ''}`}>
            <div className="om-kit-source-mini" onClick={handlePinFromMaterial}>
              <div className="om-kit-source-chip">
                <div className="om-kit-source-thumb">
                  <img src={activeCase.srcImg} alt="" draggable={false} />
                </div>
                <span className="om-kit-source-lbl">
                  {activeCase.sourceLabelOverride ?? pick('商品原图', '상품 원본', 'Source photo')}
                </span>
              </div>
              <div className="om-kit-mini-arrow" aria-hidden="true">→</div>
            </div>

            <div className="om-kit-deck">
              {/* Slot 0: 9:16 Vertical Slot */}
              <div className="om-kit-piece" data-slot="0" onClick={handlePinFromMaterial}>
                <div className="om-kit-media-box">
                  {activeCase.video ? (
                    <video
                      key={activeCase.video}
                      src={activeCase.video}
                      poster={activeCase.videoPoster}
                      autoPlay
                      loop
                      muted
                      playsInline
                      preload="auto"
                    />
                  ) : (
                    <img src={activeCase.reelImg} alt="" draggable={false} />
                  )}
                </div>
                <div className="om-kit-piece-meta">
                  <span className="om-kit-ch">{slotMeta[0].label}</span>
                  <span className="om-kit-ratio">{slotMeta[0].ratio}</span>
                </div>
              </div>

              {/* Slot 1: 16:9 Widescreen Slot (Storefront PDP or Native 16:9 Launch Film) */}
              <div className="om-kit-piece" data-slot="1" onClick={handlePinFromMaterial}>
                <div className="om-kit-media-box">
                  {activeCase.pdpVideo ? (
                    <video
                      key={activeCase.pdpVideo}
                      src={activeCase.pdpVideo}
                      poster={activeCase.pdpPoster}
                      autoPlay
                      loop
                      muted
                      playsInline
                      preload="auto"
                    />
                  ) : (
                    <img src={activeCase.pdpImg} alt="" draggable={false} />
                  )}
                </div>
                <div className="om-kit-piece-meta">
                  <span className="om-kit-ch">{slotMeta[1].label}</span>
                  <span className="om-kit-ratio">{slotMeta[1].ratio}</span>
                </div>
              </div>

              {/* Slot 2: Wide Banner Slot */}
              <div className="om-kit-piece" data-slot="2" onClick={handlePinFromMaterial}>
                <div className="om-kit-media-box">
                  <img src={activeCase.bannerImg} alt="" draggable={false} />
                </div>
                <div className="om-kit-piece-meta">
                  <span className="om-kit-ch">{slotMeta[2].label}</span>
                  <span className="om-kit-ratio">{slotMeta[2].ratio}</span>
                </div>
              </div>

              {/* Slot 3: 4:5 Portrait Feed Slot */}
              <div className="om-kit-piece" data-slot="3" onClick={handlePinFromMaterial}>
                <div className="om-kit-media-box">
                  <img src={activeCase.feedImg} alt="" draggable={false} />
                </div>
                <div className="om-kit-piece-meta">
                  <span className="om-kit-ch">{slotMeta[3].label}</span>
                  <span className="om-kit-ratio">{slotMeta[3].ratio}</span>
                </div>
              </div>

              {/* Slot 4: 1:1 Square Slot Top */}
              <div className="om-kit-piece" data-slot="4" onClick={handlePinFromMaterial}>
                <div className="om-kit-media-box">
                  <img src={activeCase.shelfImg} alt="" draggable={false} />
                </div>
                <div className="om-kit-piece-meta">
                  <span className="om-kit-ch">{slotMeta[4].label}</span>
                  <span className="om-kit-ratio">{slotMeta[4].ratio}</span>
                </div>
              </div>

              {/* Slot 5: 1:1 Square Slot Bottom */}
              <div className="om-kit-piece" data-slot="5" onClick={handlePinFromMaterial}>
                <div className="om-kit-media-box">
                  <img src={activeCase.infoImg} alt="" draggable={false} />
                </div>
                <div className="om-kit-piece-meta">
                  <span className="om-kit-ch">{slotMeta[5].label}</span>
                  <span className="om-kit-ratio">{slotMeta[5].ratio}</span>
                </div>
              </div>
            </div>
          </div>

          <div className="om-kit-stack-hint" aria-hidden="true">
            {pick('悬停展开全套', '올려서 펼치기', 'Hover to unfold')}
          </div>

          {pinned && (
            <Button
              variant="plain"
              type="button"
              className="om-kit-collapse-btn"
              onClick={event => {
                event.stopPropagation();
                handleCollapsePinned();
              }}
            >
              {pick('收起', '접기', 'Collapse')}
            </Button>
          )}
        </div>
      </div>

      {/* Pattern 3: Micro Product Thumbnail Dock + Quiet Auto-Cycle Progress */}
      <div
        className="om-kit-thumb-dock"
        role="tablist"
        aria-label={pick('切换示范案例', '샘플 키트 전환', 'Switch sample kit')}
        onMouseEnter={() => setDockHovered(true)}
        onMouseLeave={() => setDockHovered(false)}
      >
        {KIT_CASES.map((item, idx) => {
          const isActive = idx === caseIdx;
          const label = pick(item.labelZh, item.labelKo, item.labelEn);
          return (
            <Button
              variant="plain"
              key={item.id}
              type="button"
              role="tab"
              className="om-kit-thumb-btn"
              aria-selected={isActive}
              aria-label={label}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => {
                if (idx !== caseIdx) transitionToCase(idx);
              }}
            >
              <span className="om-kit-thumb-img">
                <img src={item.srcImg} alt="" draggable={false} />
              </span>
              <span className="om-kit-thumb-tip" aria-hidden="true">{label}</span>
              <span className="om-kit-thumb-prog" aria-hidden="true">
                <i ref={isActive ? activeProgRef : undefined} />
              </span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}
