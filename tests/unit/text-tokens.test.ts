import { describe, expect, it } from "vitest";
import { prepareLexicalQuery, prepareLexicalText } from "../../src/text/lexical-tokens.js";
import { normalizePhrase, normalizeText } from "../../src/text/normalize.js";

describe("prepareLexicalText", () => {
  it("applies NFKC normalization and lowercases", () => {
    expect(prepareLexicalText("ＡＢＣ　１２３")).toBe("abc 123");
    expect(prepareLexicalText("ﬁle Café")).toBe("file café");
    expect(prepareLexicalText("Straße")).toBe("straße");
  });

  it("projects CJK runs to overlapping bigrams and single chars to unigrams", () => {
    expect(prepareLexicalText("人工智能")).toBe("人工 工智 智能");
    expect(prepareLexicalText("机器学习")).toBe("机器 器学 学习");
    expect(prepareLexicalText("猫")).toBe("猫");
  });

  it("handles mixed CJK, latin words, and digits", () => {
    expect(prepareLexicalText("Python人工智能2024")).toBe("python 人工 工智 智能 2024");
    expect(prepareLexicalText("Python 编程 2024")).toBe("python 编程 2024");
  });

  it("normalizes CJK reference spacing, dash variants, and structured codes", () => {
    expect(prepareLexicalText("图 4 与 图 5")).toBe("图 4 与 图 5 图4 图5");
    expect(prepareLexicalText("图4")).toBe("图 4 图4");
    expect(prepareLexicalText("图 44")).toBe("图 44 图44");
    expect(prepareLexicalText("YD/T 1258.3—2009")).toBe("yd t 1258 3 2009 ydt125832009");
    expect(prepareLexicalText("YD/T1258.3-2009")).toBe("yd t1258 3 2009 ydt125832009");
    expect(prepareLexicalText("ISO 9001")).toBe("iso 9001 iso9001");
    expect(prepareLexicalText("iso 9001")).toBe("iso 9001");
    expect(prepareLexicalText("REPORT 2024")).toBe("report 2024");
    expect(prepareLexicalQuery("图4 与图5")).toEqual(["图", "4", "与图", "5", "图4", "图5"]);
  });

  it("does not build bigrams across CJK punctuation boundaries", () => {
    expect(prepareLexicalText("人工，智能")).toBe("人工 智能");
    expect(prepareLexicalText("机器、学习")).toBe("机器 学习");
  });

  it("supports CJK extension B code points", () => {
    expect(prepareLexicalText("\u{20000}\u{20001}")).toBe("\u{20000}\u{20001}");
    expect(prepareLexicalText("\u{20000}\u{20001}\u{20002}")).toBe(
      "\u{20000}\u{20001} \u{20001}\u{20002}",
    );
  });

  it("splits non-CJK words on punctuation and underscores", () => {
    expect(prepareLexicalText("foo_bar-baz")).toBe("foo bar baz");
    expect(prepareLexicalText("v1.2")).toBe("v1 2");
    expect(prepareLexicalText("naïve résumé 42")).toBe("naïve résumé 42");
  });

  it("keeps stopwords in document projections", () => {
    expect(prepareLexicalText("The cat and the dog")).toBe("the cat and the dog");
  });

  it("returns an empty string for punctuation-only input", () => {
    expect(prepareLexicalText("")).toBe("");
    expect(prepareLexicalText("   ")).toBe("");
    expect(prepareLexicalText("!!! --- ???")).toBe("");
  });
});

describe("prepareLexicalQuery", () => {
  it("tokenizes, dedupes, and preserves first-seen order", () => {
    expect(prepareLexicalQuery("run running run")).toEqual(["run", "running"]);
    expect(prepareLexicalQuery("智能 人工智能")).toEqual(["智能", "人工", "工智"]);
  });

  it("applies NFKC and lowercase to mixed queries", () => {
    expect(prepareLexicalQuery("Ｐｙｔｈｏｎ 人工智能?")).toEqual([
      "python",
      "人工",
      "工智",
      "智能",
    ]);
  });

  it("filters stopwords only from queries", () => {
    const stopwords = new Set(["the", "的", "什么"]);
    expect(prepareLexicalQuery("The cat 的 猫", { stopwords })).toEqual(["cat", "猫"]);
    expect(prepareLexicalQuery("什么 是 人工智能", { stopwords })).toEqual([
      "是",
      "人工",
      "工智",
      "智能",
    ]);
    expect(prepareLexicalQuery("the 的 什么", { stopwords })).toEqual([]);
  });

  it("removes CJK stopwords before bigram projection in continuous Chinese queries", () => {
    expect(prepareLexicalQuery("什么是退款政策", { stopwords: new Set(["什么", "是"]) })).toEqual([
      "退款",
      "款政",
      "政策",
    ]);
    expect(prepareLexicalQuery("退款的政策", { stopwords: new Set(["的"]) })).toEqual([
      "退款",
      "政策",
    ]);
    expect(prepareLexicalQuery("不确定退款政策", { stopwords: new Set(["不"]) })).toEqual([
      "确定",
      "定退",
      "退款",
      "款政",
      "政策",
    ]);
  });

  it("preserves token boundaries when deleting CJK stopwords between mixed tokens", () => {
    const tokens = prepareLexicalQuery("YD/T 1258.2-2009 与 YD/T 1258.3-2009 的适用范围", {
      stopwords: new Set(["与", "的"]),
    });
    expect(tokens).not.toContain("2009yd");
    expect(tokens.some((token) => token.includes("2009yd"))).toBe(false);
    for (const token of ["yd", "t", "1258", "2", "2009", "3"]) {
      expect(tokens).toContain(token);
    }
    expect(tokens).toContain("ydt125822009");
    expect(tokens).toContain("ydt125832009");
  });

  it("does not create bogus bigrams across deleted CJK stopwords", () => {
    const stopwords = new Set(["的", "与"]);
    expect(prepareLexicalQuery("引用 的 室内", { stopwords })).toEqual(["引用", "室内"]);
    expect(prepareLexicalQuery("引用与室内", { stopwords })).toEqual(["引用", "室内"]);
    expect(prepareLexicalQuery("引用 的 室内", { stopwords })).not.toContain("用室");
  });

  it("supports Han extension G characters via Unicode Script property", () => {
    expect(prepareLexicalText("\u{30000}\u{30001}")).toBe("\u{30000}\u{30001}");
    expect(prepareLexicalText("\u{30000}\u{30001}\u{30002}")).toBe(
      "\u{30000}\u{30001} \u{30001}\u{30002}",
    );
  });

  it("normalizes stopwords before matching", () => {
    const stopwords = new Set([" ＴＨＥ ", "The"]);
    expect(prepareLexicalQuery("the cat", { stopwords })).toEqual(["cat"]);
  });

  it("returns an empty array for empty or punctuation-only queries", () => {
    expect(prepareLexicalQuery("")).toEqual([]);
    expect(prepareLexicalQuery("   ")).toEqual([]);
    expect(prepareLexicalQuery("!!! ??? ...")).toEqual([]);
  });
});

describe("text normalization helpers", () => {
  it("normalizePhrase lowercases and collapses whitespace", () => {
    expect(normalizePhrase("  Hello   World \t Again  ")).toBe("hello world again");
    expect(normalizePhrase("ＡＢＣ")).toBe("ａｂｃ");
  });

  it("normalizeText applies NFKC, lowercase, and whitespace collapsing", () => {
    expect(normalizeText("  ＡＢＣ   Café\t\n ")).toBe("abc café");
    expect(normalizeText("ﬁle")).toBe("file");
  });
});
