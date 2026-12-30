//! Worker threads for blocking work. Results come back as closures that run on the UI thread.

use crate::App;
use std::{
    collections::VecDeque,
    sync::{mpsc, Arc, Condvar, Mutex},
};

type Job = Box<dyn FnOnce() + Send>;
pub type Reply = Box<dyn FnOnce(&mut App) + Send>;
pub type Wake = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct Tasks {
    queue: Arc<(Mutex<VecDeque<Job>>, Condvar)>,
    replies: mpsc::Sender<Reply>,
    wake: Wake,
}

impl Tasks {
    pub fn new(threads: usize, wake: Wake) -> (Self, mpsc::Receiver<Reply>) {
        let queue: Arc<(Mutex<VecDeque<Job>>, Condvar)> = Default::default();
        for i in 0..threads {
            let queue = queue.clone();
            std::thread::Builder::new()
                .name(format!("jg-work-{i}"))
                .spawn(move || loop {
                    let job = {
                        let mut q = queue.0.lock().unwrap_or_else(|e| e.into_inner());
                        loop {
                            match q.pop_front() {
                                Some(job) => break job,
                                None => q = queue.1.wait(q).unwrap_or_else(|e| e.into_inner()),
                            }
                        }
                    };
                    job();
                })
                .expect("spawn worker");
        }
        let (replies, rx) = mpsc::channel();
        (Self { queue, replies, wake }, rx)
    }

    pub fn run<T: Send + 'static>(&self, work: impl FnOnce() -> T + Send + 'static, done: impl FnOnce(&mut App, T) + Send + 'static) {
        let me = self.clone();
        let job = Box::new(move || {
            let out = work();
            me.reply(move |app| done(app, out));
        });
        self.queue.0.lock().unwrap_or_else(|e| e.into_inner()).push_back(job);
        self.queue.1.notify_one();
    }

    /// Run something on the UI thread, from any thread.
    pub fn reply(&self, f: impl FnOnce(&mut App) + Send + 'static) {
        if self.replies.send(Box::new(f)).is_ok() {
            (self.wake)();
        }
    }
}
