import { requestAccountChange } from "../navigationDecision";
import { changePassword } from "../auth";
import { ActionDialog } from "./ActionDialog";
import { PasswordField, PasswordHint, verifyPasswordPair } from "./PasswordField";

export function ChangePasswordDialog({
  close,
  signedOut,
}: {
  close: () => void;
  signedOut?: () => void;
}) {
  return (
    <ActionDialog
      title="Change password"
      label="Review change"
      close={close}
      review={(form) => {
        verifyPasswordPair(form, "next", "repeat");
        return "Save the new password and sign out all your current sessions?";
      }}
      submit={async (form) => {
        if (!await requestAccountChange()) return false;
        await changePassword(String(form.get("current")), String(form.get("next")));
        signedOut?.();
      }}
    >
      <PasswordField label="Current password" name="current" current />
      <PasswordField label="New password" name="next" />
      <PasswordField label="Confirm new password" name="repeat" />
      <PasswordHint />
    </ActionDialog>
  );
}
