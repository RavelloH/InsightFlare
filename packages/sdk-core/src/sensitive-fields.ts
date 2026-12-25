/** Form fields that are never measured, not even whether they were filled in.
 * No imports: the tracker ships this file only with the plugin that uses it. */

const SENSITIVE =
  /pass(?:w|code|phrase|port)|\b(?:pwd|pin|otp|cc|cvv2?|cvc2?|csc|ssn|tel|dob|bday|vat|zip|iban|swift|nid)\b|\b(?:one time|verification|security|auth|sms|secret|private) (?:code|key)|verif|captcha|credit|debit|\bcard|payment|bank|account (?:no|num)|routing|e ?mail|phone|mobile|\bfax|\bsms\b|social security|identi|\b(?:national|personal|tax|citizen) ?id|licen[cs]e (?:no|num)|address|street|postal|post ?code|birth|user ?name|\blogin\b|token|密码|口令|验证码|卡号|支付|银行|邮箱|邮件|电话|手机|身份证|证件|护照|地址|邮编|生日|用户名/;

/** Pass everything a page calls the field: its names, its id and its
 * autocomplete attribute. */
export const isSensitiveField = (names: string) =>
  SENSITIVE.test(
    names
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " "),
  );
