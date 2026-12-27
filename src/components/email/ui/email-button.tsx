import { emailTableResetStyle, emailTheme } from "./email-theme";

/** The color is on the cell, as some mail apps only draw those. */
export function EmailButton({
  children,
  href,
}: {
  children: string;
  href: string;
}) {
  return (
    <table
      role="presentation"
      cellPadding="0"
      cellSpacing="0"
      style={{ margin: "20px 0 4px", ...emailTableResetStyle }}
    >
      <tbody>
        <tr>
          <td style={{ backgroundColor: emailTheme.colors.primaryDark }}>
            <a
              href={href}
              style={{
                display: "inline-block",
                padding: "10px 16px",
                color: "#ffffff",
                fontSize: "14px",
                fontWeight: "500",
                lineHeight: "20px",
                textDecoration: "none",
              }}
            >
              {children}
            </a>
          </td>
        </tr>
      </tbody>
    </table>
  );
}
