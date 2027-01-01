//! The picture of one window under a background grant: the window bound to the process that
//! owns it, and captured from its own content, whatever covers it.

use super::MacProvider;
use crate::backend::{Backend, CaptureRequest};
use dewee_desktop_control::{
    AppId, CaptureTarget, ImageFormat, Permission, Picture, ProviderError, WindowBinding, WindowId,
};
use dewee_provider_shared::plan_capture;

impl<B: Backend> MacProvider<B> {
    /// The binding of `window`, one of `app`'s, when a picture of it can be taken now.
    /// Refuses what an element action refuses of an application, a window that is not
    /// `app`'s or not on screen, and a missing Screen Recording permission, which stops
    /// pictures alone.
    pub(super) fn bind_picture(
        &mut self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowBinding, ProviderError> {
        if !self.backend.pictures_windows() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        let pids = self.element_guard(app)?;
        if !self.backend.screen_recording_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::ScreenRecording,
            ));
        }
        // A minimised or hidden window, or one on another Space, is not listed.
        let shown = self
            .backend
            .windows()
            .into_iter()
            .find(|w| w.id == *window && w.app == *app && !w.minimized)
            .ok_or(ProviderError::TargetGone)?;
        let pid = self
            .backend
            .window_pid(&shown.id)
            .filter(|pid| pids.contains(pid))
            .ok_or(ProviderError::TargetGone)?;
        let started = self
            .backend
            .process_start(pid)
            .ok_or(ProviderError::TargetGone)?;
        Ok(WindowBinding {
            pid: u32::try_from(pid).map_err(|_| ProviderError::TargetGone)?,
            started,
            handle: shown
                .id
                .as_str()
                .parse()
                .map_err(|_| ProviderError::TargetGone)?,
        })
    }

    /// The picture of the window `binding` names, while it is still that window of `app`.
    pub(super) fn take_picture(
        &mut self,
        app: &AppId,
        binding: &WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Picture, ProviderError> {
        let window =
            WindowId::new(binding.handle.to_string()).map_err(|_| ProviderError::TargetGone)?;
        if self.bind_picture(app, &window)? != *binding {
            return Err(ProviderError::TargetGone);
        }
        let plan = plan_capture(
            &self.backend.displays(),
            &self.backend.windows(),
            &CaptureTarget::Window(window),
            None,
            max_width,
        )?;
        let (width, height) = (plan.transform.width, plan.transform.height);
        let data = self.backend.picture_window(&CaptureRequest {
            source: plan.source,
            rect: plan.rect,
            width,
            height,
            format,
            quality,
        })?;
        Ok(Picture {
            format,
            data,
            width,
            height,
        })
    }
}
