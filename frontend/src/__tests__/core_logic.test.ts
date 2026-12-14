import { describe, expect, it } from 'vitest';
import { FALLBACK_BATTLECARDS } from '../modules/battlecards/battlecardTheme';
import {
  BattlecardTrigger,
  CARD_COOLDOWN_MS,
  compileMatcher,
  matchKeywords,
} from '../modules/battlecards/keywordMatcher';
import {
  inspectLeadFieldPresence,
  interpolateScript,
  interpolateScriptSegments,
  matchesFieldPresenceFilter,
} from '../modules/leads/leadsUtils';
import { useTelesaleStore } from '../store/useTelesaleStore';

describe('Module 4 — Battlecard Keyword Matcher & 6s Cooldown', () => {
  const matcher = compileMatcher(FALLBACK_BATTLECARDS);

  it('khớp chính xác tiếng Việt có dấu, không dấu và viết tắt cho cả 5 nhóm', () => {
    const samples: Array<[string, string]> = [
      ['bên anh hiện ko có nhu cầu em nhé', 'khong_nhu_cau'],
      ['anh ko nhu cau dau', 'khong_nhu_cau'],
      ['dang ban hop goi lai sau nhe', 'dang_ban'],
      ['anh đang bận đi đường không tiện nghe', 'dang_ban'],
      ['thôi đừng gọi nữa anh từ chối', 'tu_choi_thang'],
      ['gia cao qua khong du ngan sach', 'gia_cao'],
      ['chi phí lớn đắt quá em ơi', 'gia_cao'],
      ['em gui tai lieu bao gia anh xem sau', 'gui_tai_lieu'],
      ['gửi email thông tin giúp chị', 'gui_tai_lieu'],
    ];

    for (const [utterance, expectedCardId] of samples) {
      const hit = matchKeywords(utterance, matcher);
      expect(hit, `Phải bắt được câu: "${utterance}"`).not.toBeNull();
      expect(hit?.card.id).toBe(expectedCardId);
    }

    // Chống bắt nhầm từ khác dấu thanh ("đang bàn" != "đang bận")
    expect(matchKeywords('bên anh đang bàn kế hoạch quý 4', matcher)).toBeNull();
  });

  it('hoạt động chuẩn cơ chế Cooldown 6 giây và chuyển thẻ khác tức thì', () => {
    const trigger = new BattlecardTrigger(CARD_COOLDOWN_MS);

    // Lần đầu nghe "đang bận" tại t = 1000ms -> bật thẻ dang_ban
    expect(trigger.evaluate('dang_ban', 1000)).toEqual({
      fired: true,
      reason: 'new-card',
    });

    // Lặp lại cùng thẻ dang_ban trong < 6s (t = 3500ms, 6999ms) -> bỏ qua chống nháy
    expect(trigger.evaluate('dang_ban', 3500)).toEqual({
      fired: false,
      reason: 'cooldown',
    });
    expect(trigger.evaluate('dang_ban', 6999)).toEqual({
      fired: false,
      reason: 'cooldown',
    });

    // Đang trong cooldown của dang_ban nhưng khách nói sang "gửi tài liệu" (t = 4200ms) -> nhảy sang gui_tai_lieu ngay!
    expect(trigger.evaluate('gui_tai_lieu', 4200)).toEqual({
      fired: true,
      reason: 'new-card',
    });

    // Lặp lại gui_tai_lieu khi chưa đủ 6s (t = 9000ms) -> vẫn khóa
    expect(trigger.evaluate('gui_tai_lieu', 9000)).toEqual({
      fired: false,
      reason: 'cooldown',
    });

    // Sau > CARD_COOLDOWN_MS kể từ t = 4200ms -> gui_tai_lieu kích hoạt lại bình thường
    expect(trigger.evaluate('gui_tai_lieu', 4200 + CARD_COOLDOWN_MS + 100)).toEqual({
      fired: true,
      reason: 'cooldown-expired',
    });
  });

  it('xử lý 100 câu thoại liên tiếp hoàn thành dưới 50ms', () => {
    const corpus = [
      'alo em nghe đây có việc gì thế',
      'anh ko có nhu cầu em ơi',
      'bên chị dang ban hop luc khac goi lai',
      'gia cao qua bên anh chưa duyệt ngân sách',
      'thôi em gui tai lieu giúp anh để anh đọc sau nhé',
    ];
    const utterances = Array.from({ length: 100 }, (_, i) => corpus[i % corpus.length]);

    const t0 = performance.now();
    let hitCount = 0;
    for (const line of utterances) {
      if (matchKeywords(line, matcher)) hitCount++;
    }
    const elapsedMs = performance.now() - t0;

    expect(hitCount).toBe(80);
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe('Module 2 — Nội suy kịch bản cá nhân hóa (Script Interpolation)', () => {
  it('thay thế chuẩn biến mặc định và cột tự chế bất kỳ từ Excel', () => {
    const lead: Record<string, unknown> = {
      ID: 'L010',
      Danh_Xung: 'Chị',
      Ten_Khach: 'Lê Minh Châu',
      Cong_Ty: 'Fintech Á Châu',
      Diem_Cham_Hook: 'mở rộng đội telesale lên 30 nhân sự',
      Ma_So_Thue: '0109988776',
      CRM_Hien_Tai: 'HubSpot',
    };

    const template =
      'Chào {{Danh_Xung}} {{Ten_Khach}} tại {{Cong_Ty}} (MST: {{Ma_So_Thue}}), em thấy bên mình đang dùng {{crm_hien_tai}} và chuẩn bị {{Diem_Cham_Hook}}.';

    const output = interpolateScript(template, lead);
    expect(output).toBe(
      'Chào Chị Lê Minh Châu tại Fintech Á Châu (MST: 0109988776), em thấy bên mình đang dùng HubSpot và chuẩn bị mở rộng đội telesale lên 30 nhân sự.'
    );
  });

  it('hiển thị fallback sạch khi dữ liệu rỗng/null/undefined, không lọt chuỗi bẩn hay {{...}}', () => {
    const sparseLead: Record<string, unknown> = {
      ID: 'L011',
      Danh_Xung: '',
      Ten_Khach: '   ',
      Cong_Ty: null,
      Diem_Cham_Hook: undefined,
      Ma_Khach_VIP: 'null',
      Nguon_Tiep_Can: 'undefined',
    };

    const template =
      'Xin chào {{Danh_Xung}} {{Ten_Khach}} bên {{Cong_Ty}} — mục tiêu {{Diem_Cham_Hook}}, gói {{Goi_Chua_Co}}, mã {{Ma_Khach_VIP}} / {{Nguon_Tiep_Can}}.';

    const output = interpolateScript(template, sparseLead);
    const outputWhenNoLead = interpolateScript(template, null);

    for (const rendered of [output, outputWhenNoLead]) {
      expect(rendered.toLowerCase()).not.toContain('undefined');
      expect(rendered.toLowerCase()).not.toContain('null');
      expect(rendered).not.toMatch(/\{\{.*?\}\}/);
    }

    const segments = interpolateScriptSegments('Gói {{Goi_VIP}}', sparseLead);
    expect(segments).toEqual([
      { type: 'text', content: 'Gói ' },
      { type: 'fallback', content: '[Goi VIP]', varName: 'Goi_VIP' },
    ]);
  });
});

describe('Store Integration — Tín hiệu liên Module (Zustand)', () => {
  it('bắn callEndedSignal khi OFFHOOK -> IDLE và đồng bộ liveTranscript / pendingAiNote', () => {
    const store = useTelesaleStore.getState();
    store.clearTranscript();
    store.clearPendingAiNote();
    store.setCallState('IDLE');

    const prevSignal = useTelesaleStore.getState().callEndedSignal;
    store.setCallState('OFFHOOK');
    store.appendTranscript('Khách bảo gửi thông tin qua email.');
    store.setCallState('IDLE');

    const afterState = useTelesaleStore.getState();
    expect(afterState.callEndedSignal).not.toBeNull();
    expect(afterState.callEndedSignal).not.toBe(prevSignal);
    expect(afterState.liveTranscript).toBe('Khách bảo gửi thông tin qua email.');

    store.setPendingAiNote({
      status: 'Đã gửi tài liệu',
      note: 'Đã gửi báo giá qua email cho khách.',
    });
    expect(useTelesaleStore.getState().pendingAiNote).toEqual({
      status: 'Đã gửi tài liệu',
      note: 'Đã gửi báo giá qua email cho khách.',
    });
    store.clearPendingAiNote();
    expect(useTelesaleStore.getState().pendingAiNote).toBeNull();
  });
});

describe('Module 2 — Lọc Key Selling Point, Ghi chú & Tình trạng', () => {
  const rowHasAll = {
    Cong_Ty: 'Cty Đủ',
    'Keyselling Point': 'Miễn phí chuyển tiền quốc tế',
    Ghi_Chu_Chi_Tiet: 'Khách hẹn thứ 5',
    Trang_Thai_Goi: 'Quan tâm/Hẹn demo',
  };
  const rowHasOnlyNote = {
    Cong_Ty: 'Cty Chỉ Note',
    'Keyselling Point': '',
    ghi_chu: 'Đã gửi mail',
    Trang_Thai_Goi: 'Chưa gọi',
  };
  const rowMissingAll = {
    Cong_Ty: 'Cty Trống',
    Diem_Cham_Hook: '—',
    Ghi_Chu_Chi_Tiet: '',
    Trang_Thai_Goi: 'Chưa gọi',
  };

  it('nhận diện chính xác các biến thể cột KSP, Ghi chú, Tình trạng', () => {
    expect(inspectLeadFieldPresence(rowHasAll)).toEqual({
      hasKsp: true,
      hasNote: true,
      hasStatus: true,
    });
    expect(inspectLeadFieldPresence(rowHasOnlyNote)).toEqual({
      hasKsp: false,
      hasNote: true,
      hasStatus: false,
    });
    expect(inspectLeadFieldPresence(rowMissingAll)).toEqual({
      hasKsp: false,
      hasNote: false,
      hasStatus: false,
    });
  });

  it('lọc chuẩn Đã có / Chưa có theo từng trường và tổng hợp', () => {
    expect(matchesFieldPresenceFilter(rowHasOnlyNote, 'has', 'any')).toBe(true);
    expect(matchesFieldPresenceFilter(rowMissingAll, 'has', 'any')).toBe(false);
    expect(matchesFieldPresenceFilter(rowMissingAll, 'missing', 'any')).toBe(true);
    expect(matchesFieldPresenceFilter(rowHasOnlyNote, 'missing', 'any')).toBe(false);
    expect(matchesFieldPresenceFilter(rowHasOnlyNote, 'missing', 'ksp')).toBe(true);
    expect(matchesFieldPresenceFilter(rowHasAll, 'has', 'all3')).toBe(true);
    expect(matchesFieldPresenceFilter(rowHasOnlyNote, 'missing', 'all3')).toBe(true);
  });
});
