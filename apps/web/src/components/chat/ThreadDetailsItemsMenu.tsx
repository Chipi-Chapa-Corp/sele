import type { ThreadDetailsDensity, ThreadDetailsPresentation } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import {
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
} from "../ui/menu";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

/** Menu body that shows and hides thread details items. Dashboard, popup, and Settings share it. */
export function ThreadDetailsItemsMenuItems({
  showLayoutOptions = false,
}: {
  readonly showLayoutOptions?: boolean;
}) {
  const gt = useGT();
  const visibility = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const presentation = useClientSettings((settings) => settings.threadDetailsPresentation);
  const density = useClientSettings((settings) => settings.threadDetailsDensity);
  const m = useMessages();

  return (
    <>
      {showLayoutOptions ? (
        <>
          <MenuGroup>
            <MenuGroupLabel>
              <T>Layout</T>
            </MenuGroupLabel>
            <MenuRadioGroup
              value={presentation}
              onValueChange={(value) =>
                updateClientSettings({
                  threadDetailsPresentation: value as ThreadDetailsPresentation,
                })
              }
            >
              <MenuRadioItem value="dashboard">{gt`Dashboard tab`}</MenuRadioItem>
              <MenuRadioItem value="popup">{gt`Floating popup`}</MenuRadioItem>
              <MenuRadioItem value="off">{gt`Hidden`}</MenuRadioItem>
            </MenuRadioGroup>
          </MenuGroup>
          {presentation === "dashboard" ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Density</T>
                </MenuGroupLabel>
                <MenuRadioGroup
                  value={density}
                  onValueChange={(value) =>
                    updateClientSettings({
                      threadDetailsDensity: value as ThreadDetailsDensity,
                    })
                  }
                >
                  <MenuRadioItem value="comfortable">{gt`Comfortable`}</MenuRadioItem>
                  <MenuRadioItem value="compact">{gt`Compact`}</MenuRadioItem>
                </MenuRadioGroup>
              </MenuGroup>
            </>
          ) : null}
          <MenuSeparator />
        </>
      ) : null}
      <MenuGroup>
        <MenuGroupLabel>
          <T>Show in thread details</T>
        </MenuGroupLabel>
        {THREAD_DETAILS_ITEMS.map((item) => (
          <MenuCheckboxItem
            key={item.id}
            checked={visibility[item.id]}
            onCheckedChange={(checked) =>
              updateClientSettings({
                threadDetailsItems: setThreadDetailsItem(getClientSettings(), item, checked),
              })
            }
          >
            {m(item.label)}
          </MenuCheckboxItem>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem
        disabled={
          isDefaultThreadDetailsVisibility(visibility) &&
          isDefaultThreadDetailsOrder(order) &&
          density === "comfortable"
        }
        onClick={() => updateClientSettings(RESET_THREAD_DETAILS_ITEMS)}
      >
        <T>Reset to default</T>
      </MenuItem>
    </>
  );
}
